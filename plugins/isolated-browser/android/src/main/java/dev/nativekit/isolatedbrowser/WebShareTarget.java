package dev.nativekit.isolatedbrowser;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.MimeTypeMap;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Item 16 (HOST process): Web Share Target. MiniAppShareTargetActivity hands each incoming
 * ACTION_SEND / ACTION_SEND_MULTIPLE here; the text fields are kept and the files (at most 10,
 * 16 MiB in total) are copied into cache/nativekit-share-target/<shareId>/ so the sending
 * app's URI grant is not needed later. Host JS takes the pending share, asks the user which
 * mini app receives it (host chooser), and the receiving session reads the files in chunks.
 * Shares are deleted when host JS discards them, or after 10 minutes.
 */
final class WebShareTarget {
    private WebShareTarget() {}

    static final int MAX_FILES = 10;
    static final long MAX_TOTAL_BYTES = 16L * 1024 * 1024;
    // F14: the share activity is exported, so any app can spam shares and
    // prompt-bomb the host. Bound the untaken queue; extra shares are
    // refused (the sender sees nothing happen) until the user drains it.
    static final int MAX_PENDING_SHARES = 5;
    private static final long TTL_MS = 10 * 60 * 1000L;
    private static final int MAX_CHUNK = 1024 * 1024;
    private static final Handler main = new Handler(Looper.getMainLooper());

    private static final class SharedFile {
        final File file;
        final String name;
        final String type;
        SharedFile(File file, String name, String type) { this.file = file; this.name = name; this.type = type; }
    }

    private static final class Share {
        final String id;
        final File dir;
        String title;
        String text;
        String url;
        final List<SharedFile> files = new ArrayList<>();
        boolean taken;
        Share(String id, File dir) { this.id = id; this.dir = dir; }
    }

    private static final Map<String, Share> shares = new ConcurrentHashMap<>();
    private static volatile WebSpeech.Emitter emitter;

    static void attach(WebSpeech.Emitter events) { emitter = events; }

    private static File root(Context context) { return new File(context.getCacheDir(), "nativekit-share-target"); }

    private static String clip(String value, int max) {
        if (value == null) return null;
        String trimmed = value.trim();
        if (trimmed.isEmpty()) return null;
        return trimmed.length() > max ? trimmed.substring(0, max) : trimmed;
    }

    private static boolean isUrl(String value) {
        if (value == null || value.contains(" ") || value.contains("\n")) return false;
        String lower = value.toLowerCase(java.util.Locale.ROOT);
        return lower.startsWith("https://") || lower.startsWith("http://");
    }

    private static String displayName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.isEmpty()) return name;
            }
        } catch (Exception ignored) { }
        String last = uri.getLastPathSegment();
        return last == null || last.isEmpty() ? "file" : last;
    }

    private static String safeName(String name) {
        String cleaned = name.replaceAll("[\\\\/:*?\"<>|\\x00-\\x1f]", "_");
        if (cleaned.length() > 120) cleaned = cleaned.substring(cleaned.length() - 120);
        return cleaned.isEmpty() || cleaned.equals(".") || cleaned.equals("..") ? "file" : cleaned;
    }

    /**
     * The share activity is exported, so any app can hand us a content:// URI. Reading a URI of
     * this app's own provider (FileProvider over files/ and cache/) would copy the host's private
     * files to a mini app (confused deputy). Accept only a provider that resolves and belongs to
     * another package.
     */
    @SuppressWarnings("deprecation")
    static boolean fromOtherApp(Context context, Uri uri) {
        String authority = uri.getAuthority();
        if (authority == null || authority.isEmpty()) return false;
        String own = context.getPackageName();
        try {
            android.content.pm.PackageInfo self = context.getPackageManager().getPackageInfo(own, android.content.pm.PackageManager.GET_PROVIDERS);
            if (self.providers != null) {
                for (android.content.pm.ProviderInfo mine : self.providers) {
                    if (mine == null || mine.authority == null) continue;
                    for (String name : mine.authority.split(";")) if (authority.equals(name)) return false;
                }
            }
        } catch (Exception ignored) {
            return false;
        }
        android.content.pm.ProviderInfo provider = context.getPackageManager().resolveContentProvider(authority, 0);
        return provider != null && provider.packageName != null && !own.equals(provider.packageName);
    }

    /** Copies an incoming share (call off the main thread). Returns false when nothing usable was shared. */
    @SuppressWarnings("deprecation")
    static boolean receive(Context context, Intent intent) {
        cleanupExpired(context);
        long pendingCount = shares.values().stream().filter(s -> !s.taken).count();
        if (pendingCount >= MAX_PENDING_SHARES) return false;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return false;
        String id = UUID.randomUUID().toString();
        File dir = new File(root(context), id);
        Share share = new Share(id, dir);
        share.title = clip(intent.getStringExtra(Intent.EXTRA_SUBJECT), 1000);
        if (share.title == null) share.title = clip(intent.getStringExtra(Intent.EXTRA_TITLE), 1000);
        CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        String body = clip(text == null ? null : text.toString(), 4000);
        if (isUrl(body)) share.url = body; else share.text = body;

        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) uris.add(uri);
        } else {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        ContentResolver resolver = context.getContentResolver();
        long total = 0;
        for (Uri uri : uris) {
            if (share.files.size() >= MAX_FILES) break;
            if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) continue; // never file:// paths of our own data
            if (!fromOtherApp(context, uri)) continue; // never our own FileProvider (files/, cache/) or an unknown provider
            String name = safeName(displayName(resolver, uri));
            String type = resolver.getType(uri);
            if (type == null || type.isEmpty()) {
                int dot = name.lastIndexOf('.');
                String guessed = dot < 0 ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase(java.util.Locale.ROOT));
                type = guessed == null ? "application/octet-stream" : guessed;
            }
            if (!dir.exists() && !dir.mkdirs()) break;
            File out = new File(dir, share.files.size() + "-" + name);
            boolean ok = false;
            try (InputStream in = resolver.openInputStream(uri); OutputStream os = new FileOutputStream(out)) {
                if (in != null) {
                    byte[] buffer = new byte[64 * 1024];
                    int read;
                    ok = true;
                    while ((read = in.read(buffer)) > 0) {
                        total += read;
                        if (total > MAX_TOTAL_BYTES) { ok = false; break; }
                        os.write(buffer, 0, read);
                    }
                }
            } catch (Exception error) {
                ok = false;
            }
            if (!ok) {
                //noinspection ResultOfMethodCallIgnored
                out.delete();
                if (total > MAX_TOTAL_BYTES) break;
                continue;
            }
            share.files.add(new SharedFile(out, name, type));
        }
        if (share.title == null && share.text == null && share.url == null && share.files.isEmpty()) { deleteDir(dir); return false; }
        shares.put(id, share);
        main.postDelayed(() -> discard(id), TTL_MS);
        WebSpeech.Emitter out = emitter;
        if (out != null) {
            JSObject data = new JSObject();
            data.put("shareId", id);
            main.post(() -> out.emit("shareTarget", "incoming", "incoming", data));
        }
        return true;
    }

    /**
     * Shows or hides the "Mini app" entry in Android's share sheet. Host JS turns it on only
     * while at least one installed mini app declares a share_target.
     */
    static void setEnabled(Context context, PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        try {
            android.content.ComponentName component = new android.content.ComponentName(context, MiniAppShareTargetActivity.class);
            context.getPackageManager().setComponentEnabledSetting(component,
                enabled ? android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                        : android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                android.content.pm.PackageManager.DONT_KILL_APP);
            JSObject result = new JSObject();
            result.put("enabled", enabled);
            call.resolve(result);
        } catch (Exception error) {
            call.reject(error.getMessage() == null ? "Could not change the share entry" : error.getMessage(), error);
        }
    }

    /** The oldest share host JS has not taken yet (text fields + file names / types / sizes). */
    static void pending(PluginCall call) {
        Share next = null;
        for (Share share : shares.values()) if (!share.taken) { next = share; break; }
        JSObject out = new JSObject();
        if (next != null) {
            next.taken = true;
            JSObject share = new JSObject();
            share.put("shareId", next.id);
            if (next.title != null) share.put("title", next.title);
            if (next.text != null) share.put("text", next.text);
            if (next.url != null) share.put("url", next.url);
            JSArray files = new JSArray();
            for (SharedFile file : next.files) {
                JSObject item = new JSObject();
                item.put("name", file.name);
                item.put("type", file.type);
                item.put("size", file.file.length());
                files.put(item);
            }
            share.put("files", files);
            out.put("share", share);
        }
        call.resolve(out);
    }

    /** Host chooser: which mini app receives the share. Resolves { appId } or {} when cancelled. */
    static void choose(Context context, PluginCall call) {
        Share share = shares.get(call.getString("shareId", ""));
        if (share == null) { call.resolve(new JSObject()); return; }
        List<MiniAppChooserActivity.Item> items = new ArrayList<>();
        JSArray apps = call.getArray("apps", new JSArray());
        for (int i = 0; apps != null && i < apps.length() && i < 200; i++) {
            JSONObject app = apps.optJSONObject(i);
            if (app == null) continue;
            String id = app.optString("id", "");
            String name = app.optString("name", id);
            if (!id.isEmpty()) items.add(new MiniAppChooserActivity.Item(id, name.length() > 80 ? name.substring(0, 80) : name));
        }
        String subtitle = items.isEmpty() ? "No installed app can receive this share" : "Pick the app that receives what you shared";
        MiniAppChooserActivity.show(context, "Share to", subtitle, items, picked -> {
            JSObject out = new JSObject();
            if (picked != null) out.put("appId", picked);
            call.resolve(out);
        });
    }

    /** A chunk of a shared file as base64 (at most 1 MiB). */
    static void read(PluginCall call) {
        Share share = shares.get(call.getString("shareId", ""));
        Integer index = call.getInt("index");
        if (share == null || index == null || index < 0 || index >= share.files.size()) { NativeKitWebPlatformPlugin.fail(call, "NOT_FOUND", "No such shared file"); return; }
        long offset = Math.max(0, call.getInt("offset", 0));
        int length = Math.max(1, Math.min(call.getInt("length", MAX_CHUNK), MAX_CHUNK));
        File file = share.files.get(index).file;
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            long size = raf.length();
            if (offset >= size) {
                JSObject out = new JSObject();
                out.put("data", "");
                out.put("eof", true);
                call.resolve(out);
                return;
            }
            int count = (int) Math.min(length, size - offset);
            byte[] bytes = new byte[count];
            raf.seek(offset);
            raf.readFully(bytes);
            JSObject out = new JSObject();
            out.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
            out.put("eof", offset + count >= size);
            call.resolve(out);
        } catch (Exception error) {
            NativeKitWebPlatformPlugin.fail(call, "NOT_READABLE", "The shared file could not be read");
        }
    }

    static void discard(PluginCall call) {
        discard(call.getString("shareId", ""));
        call.resolve();
    }

    static void discard(String id) {
        Share share = id == null ? null : shares.remove(id);
        if (share != null) deleteDir(share.dir);
    }

    private static void cleanupExpired(Context context) {
        File[] dirs = root(context).listFiles();
        if (dirs == null) return;
        long now = System.currentTimeMillis();
        for (File dir : dirs) if (!shares.containsKey(dir.getName()) && now - dir.lastModified() > TTL_MS) deleteDir(dir);
    }

    private static void deleteDir(File dir) {
        File[] files = dir.listFiles();
        if (files != null) for (File file : files) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
        //noinspection ResultOfMethodCallIgnored
        dir.delete();
    }
}
