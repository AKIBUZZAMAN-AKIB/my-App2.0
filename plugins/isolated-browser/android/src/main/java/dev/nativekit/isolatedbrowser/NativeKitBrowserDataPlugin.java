package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.ResultReceiver;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.webkit.MimeTypeMap;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewDatabase;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Native persistence and device APIs for the browser start page: SQLite storage, haptics, share sheet, clipboard,
 * DownloadManager downloads, and accurate deletion (SQL DELETE + VACUUM, files, WebView data).
 * Everything here is NOT run on a device in CI; see the unit tests for the DB layer.
 */
@CapacitorPlugin(name = "NativeKitBrowserData")
public final class NativeKitBrowserDataPlugin extends Plugin {
    private BrowserDb db;

    @Override public void load() { db = new BrowserDb(getContext()); }

    /** "Clear on exit": history rows are removed from SQLite when the host activity is destroyed. */
    @Override protected void handleOnDestroy() {
        try {
            if (db != null && "true".equals(db.kvAll().optString("b2.clearOnExit", ""))) db.clearHistory();
        } catch (Exception ignored) { /* best effort at process end */ }
        super.handleOnDestroy();
    }

    // ---------------- storage ----------------
    @PluginMethod
    public void hydrate(PluginCall call) {
        try {
            JSObject out = new JSObject();
            out.put("kv", db.kvAll());
            JSObject tables = new JSObject();
            for (String t : BrowserDb.TABLES.keySet()) tables.put(t, db.list(t));
            out.put("tables", tables);
            out.put("apiLevel", Build.VERSION.SDK_INT);
            call.resolve(out);
        } catch (Exception e) { call.reject(msg(e), e); }
    }

    @PluginMethod
    public void kvSet(PluginCall call) {
        try { db.kvSet(req(call, "key"), call.getString("value", "")); call.resolve(); } catch (Exception e) { call.reject(msg(e), e); }
    }

    @PluginMethod
    public void kvRemove(PluginCall call) {
        try { JSObject o = new JSObject(); o.put("deleted", db.kvRemove(req(call, "key"))); call.resolve(o); } catch (Exception e) { call.reject(msg(e), e); }
    }

    @PluginMethod
    public void syncTable(PluginCall call) {
        try {
            JSArray rows = call.getArray("rows", new JSArray());
            call.resolve(new JSObject(db.sync(req(call, "table"), rows).toString()));
        } catch (Exception e) { call.reject(msg(e), e); }
    }

    @PluginMethod
    public void clearHistory(PluginCall call) {
        try { JSObject o = new JSObject(); o.put("deleted", db.clearHistory()); call.resolve(o); } catch (Exception e) { call.reject(msg(e), e); }
    }

    // ---------------- device APIs ----------------
    @PluginMethod
    public void haptic(PluginCall call) {
        String kind = call.getString("kind", "tick");
        int c = "confirm".equals(kind) ? (Build.VERSION.SDK_INT >= 30 ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.VIRTUAL_KEY)
            : "reject".equals(kind) ? (Build.VERSION.SDK_INT >= 30 ? HapticFeedbackConstants.REJECT : HapticFeedbackConstants.LONG_PRESS)
            : "heavy".equals(kind) ? HapticFeedbackConstants.LONG_PRESS : HapticFeedbackConstants.KEYBOARD_TAP;
        getActivity().runOnUiThread(() -> { try { getBridge().getWebView().performHapticFeedback(c); } catch (Exception ignored) { } });
        call.resolve();
    }

    @PluginMethod
    public void share(PluginCall call) {
        try {
            String url = call.getString("url", ""), title = call.getString("title", ""), text = call.getString("text", "");
            Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain");
            send.putExtra(Intent.EXTRA_SUBJECT, title);
            send.putExtra(Intent.EXTRA_TEXT, url.isEmpty() ? text : (text.isEmpty() ? url : text + "\n" + url));
            Intent chooser = Intent.createChooser(send, title.isEmpty() ? null : title);
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(chooser);
            call.resolve();
        } catch (Exception e) { call.reject(msg(e), e); }
    }

    @PluginMethod
    public void clipboardWrite(PluginCall call) {
        try {
            ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            cm.setPrimaryClip(ClipData.newPlainText(call.getString("label", "text"), call.getString("text", "")));
            call.resolve();
        } catch (Exception e) { call.reject(msg(e), e); }
    }

    @PluginMethod
    public void clipboardRead(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            JSObject o = new JSObject();
            String text = "";
            try {
                ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
                ClipData clip = cm.getPrimaryClip();
                if (clip != null && clip.getItemCount() > 0 && clip.getItemAt(0).getText() != null) text = clip.getItemAt(0).getText().toString();
            } catch (Exception ignored) { }
            o.put("text", text);
            call.resolve(o);
        });
    }

    // ---------------- downloads (Android DownloadManager) ----------------
    private DownloadManager dm() { return (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE); }

    private static String safeName(String n) {
        String s = n == null ? "download" : n.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]+", "_").trim();
        if (s.isEmpty() || s.equals(".") || s.equals("..")) s = "download";
        return s.length() > 120 ? s.substring(0, 120) : s;
    }

    @PluginMethod
    public void startDownload(PluginCall call) {
        try {
            String url = req(call, "url");
            Uri uri = Uri.parse(url);
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
            if (!scheme.equals("http") && !scheme.equals("https")) throw new IllegalArgumentException("Only http and https downloads are allowed");
            String name = safeName(call.getString("name", "download"));
            boolean device = "device".equals(call.getString("location", "app"));
            DownloadManager.Request r = new DownloadManager.Request(uri);
            r.setTitle(name);
            r.setNotificationVisibility(call.getBoolean("notify", true) ? DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED : DownloadManager.Request.VISIBILITY_HIDDEN);
            if (call.getString("mime") != null && !call.getString("mime").isEmpty()) r.setMimeType(call.getString("mime"));
            if (device) r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            else r.setDestinationInExternalFilesDir(getContext(), Environment.DIRECTORY_DOWNLOADS, name);
            long id = dm().enqueue(r);
            JSObject o = new JSObject();
            o.put("dmId", id);
            call.resolve(o);
        } catch (Exception e) { call.reject(msg(e), e); }
    }

    /** Progress for a list of DownloadManager ids: [{dmId,status,got,size,path,err}]. */
    @PluginMethod
    public void downloadStatus(PluginCall call) {
        try {
            JSArray ids = call.getArray("dmIds", new JSArray());
            JSONArray out = new JSONArray();
            for (int i = 0; i < ids.length(); i++) {
                long id = ids.getLong(i);
                JSONObject o = new JSONObject().put("dmId", id);
                try (Cursor c = dm().query(new DownloadManager.Query().setFilterById(id))) {
                    if (c == null || !c.moveToFirst()) { o.put("status", "missing"); }
                    else {
                        int st = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                        o.put("got", c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)));
                        o.put("size", Math.max(0, c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES))));
                        String local = c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI));
                        o.put("path", pathOf(local));
                        String mime = c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_MEDIA_TYPE));
                        if (mime != null) o.put("mime", mime);
                        o.put("status", st == DownloadManager.STATUS_SUCCESSFUL ? "done" : st == DownloadManager.STATUS_FAILED ? "error"
                            : st == DownloadManager.STATUS_PENDING ? "queued" : "running");
                        if (st == DownloadManager.STATUS_FAILED) o.put("err", "Download failed (code " + c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON)) + ")");
                    }
                }
                out.put(o);
            }
            call.resolve(new JSObject().put("items", out));
        } catch (Exception e) { call.reject(msg(e), e); }
    }

    private static String pathOf(String localUri) {
        if (localUri == null) return "";
        Uri u = Uri.parse(localUri);
        return "file".equals(u.getScheme()) && u.getPath() != null ? u.getPath() : localUri;
    }

    /**
     * content: URIs a download may legitimately live behind. Authority alone
     * is not enough: "media" and "downloads" serve the whole device library,
     * so the path is allowlisted to a single download item —
     * media -> /external/downloads/<id> (MediaStore.Downloads),
     * downloads -> /all_downloads/<id> or /my_downloads/<id> (DownloadManager).
     * Our own FileProvider is already confined by file_paths.xml.
     */
    private boolean allowedContentUri(Uri uri) {
        if (!"content".equals(uri.getScheme())) return false;
        String authority = uri.getAuthority();
        if (authority == null) return false;
        if (authority.equals(getContext().getPackageName() + ".fileprovider")) return true;
        List<String> seg = uri.getPathSegments();
        if (authority.equals("media")) {
            return seg.size() == 3 && seg.get(0).equals("external")
                && seg.get(1).equals("downloads") && isNumericId(seg.get(2));
        }
        if (authority.equals("downloads")) {
            return seg.size() == 2
                && (seg.get(0).equals("all_downloads") || seg.get(0).equals("my_downloads"))
                && isNumericId(seg.get(1));
        }
        return false;
    }

    private static boolean isNumericId(String segment) {
        if (segment == null || segment.isEmpty()) return false;
        for (int i = 0; i < segment.length(); i++) {
            char c = segment.charAt(i);
            if (c < '0' || c > '9') return false;
        }
        return true;
    }

    /** The provider's display name for the chooser title, or null. */
    private String displayName(Uri uri) {
        try (Cursor c = getContext().getContentResolver()
                .query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String name = c.getString(0);
                if (name != null && !name.trim().isEmpty()) return name;
            }
        } catch (Exception ignored) { }
        return null;
    }

    /** App download folders a plain file path may point into (canonical, symlink-safe). */
    private boolean isDownloadFile(File file) {
        try {
            String path = file.getCanonicalFile().getPath();
            File[] roots = {
                getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS),
                new File(getContext().getFilesDir(), "downloads"),
            };
            for (File root : roots) {
                if (root == null) continue;
                String rootPath = root.getCanonicalFile().getPath();
                if (path.startsWith(rootPath + File.separator)) return true;
            }
        } catch (Exception e) {
            return false;
        }
        return false;
    }

    @PluginMethod
    public void openDownload(PluginCall call) {
        try {
            Uri uri = null;
            String title = "Open download";
            String mime = null;
            if (call.hasOption("dmId") && call.getLong("dmId") != null && call.getLong("dmId") > 0) uri = dm().getUriForDownloadedFile(call.getLong("dmId"));
            String path = call.getString("path", "");
            if (uri == null && path.startsWith("content:")) {
                Uri parsed = Uri.parse(path);
                // Never hand an arbitrary provider to another app with a read
                // grant: only our FileProvider, or one MediaStore/DownloadManager
                // download item (path-allowlisted, not the whole authority).
                if (allowedContentUri(parsed)) uri = parsed;
            }
            if (uri == null && !path.isEmpty()) {
                File f = new File(path);
                if (f.isFile() && isDownloadFile(f)) {
                    uri = androidx.core.content.FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
                    title = f.getName();
                    int dot = title.lastIndexOf('.');
                    if (dot > 0) mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(title.substring(dot + 1).toLowerCase());
                }
            }
            if (uri == null) throw new IllegalStateException("The file is no longer available");
            // Name the actual file in the chooser when the provider knows it,
            // so the grant is never approved under a generic title.
            if ("Open download".equals(title)) {
                String name = displayName(uri);
                if (name != null) title = name;
            }
            // The MIME type is never caller-controlled (a spoofed type could
            // steer the file to a chosen app): extension or provider only.
            if (mime == null) {
                try { mime = getContext().getContentResolver().getType(uri); } catch (Exception ignored) { }
            }
            if (mime == null || mime.isEmpty() || mime.contains("*")) mime = "application/octet-stream";
            Intent view = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            // Always a chooser: the user sees the file name and picks the app,
            // instead of a default handler silently receiving the read grant.
            Intent chooser = Intent.createChooser(view, title)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(chooser);
            call.resolve();
        } catch (Exception e) { call.reject(msg(e), e); }
    }

    /** Saves page-generated bytes (base64) as a real file: app downloads folder, or the public Downloads folder. */
    @PluginMethod
    public void saveFile(PluginCall call) {
        try {
            String name = safeName(call.getString("name", "file"));
            byte[] data = Base64.decode(req(call, "base64"), Base64.DEFAULT);
            String mime = call.getString("mime", "application/octet-stream");
            String path;
            if ("device".equals(call.getString("location", "app")) && Build.VERSION.SDK_INT >= 29) {
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.Downloads.DISPLAY_NAME, name);
                cv.put(MediaStore.Downloads.MIME_TYPE, mime);
                ContentResolver cr = getContext().getContentResolver();
                Uri u = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                if (u == null) throw new IllegalStateException("Could not create the file in Downloads");
                try (OutputStream os = cr.openOutputStream(u)) { os.write(data); }
                path = u.toString();
            } else {
                File dir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) dir = new File(getContext().getFilesDir(), "downloads");
                dir.mkdirs();
                File f = uniqueFile(dir, name);
                try (FileOutputStream os = new FileOutputStream(f)) { os.write(data); }
                path = f.getAbsolutePath();
            }
            call.resolve(new JSObject().put("path", path).put("size", data.length));
        } catch (Exception e) { call.reject(msg(e), e); }
    }

    private static File uniqueFile(File dir, String name) {
        File f = new File(dir, name);
        int dot = name.lastIndexOf('.');
        String stem = dot > 0 ? name.substring(0, dot) : name, ext = dot > 0 ? name.substring(dot) : "";
        for (int i = 1; f.exists(); i++) f = new File(dir, stem + " (" + i + ")" + ext);
        return f;
    }

    /**
     * Deletes downloads for real: DownloadManager entry (which removes its file), the file itself, a MediaStore row,
     * then the SQL row. Verifies the file is gone and reports anything that survived.
     * items: [{id, dmId?, path?}]
     */
    @PluginMethod
    public void deleteDownloads(PluginCall call) {
        try {
            JSArray items = call.getArray("items", new JSArray());
            List<String> ids = new ArrayList<>();
            JSONArray survivors = new JSONArray();
            int files = 0;
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.getJSONObject(i);
                String id = it.optString("id");
                long dmId = it.optLong("dmId", 0);
                String path = it.optString("path", "");
                if (dmId > 0) { try { dm().remove(dmId); } catch (Exception ignored) { } }
                boolean present = false;
                if (path.startsWith("content:")) {
                    try { getContext().getContentResolver().delete(Uri.parse(path), null, null); } catch (Exception ignored) { }
                    try (Cursor c = getContext().getContentResolver().query(Uri.parse(path), new String[] {"_id"}, null, null, null)) { present = c != null && c.moveToFirst(); } catch (Exception ignored) { }
                    files++;
                } else if (!path.isEmpty()) {
                    File f = new File(path);
                    if (f.exists()) { files++; if (!f.delete()) f.deleteOnExit(); }
                    present = f.exists();
                }
                if (dmId > 0) { try (Cursor c = dm().query(new DownloadManager.Query().setFilterById(dmId))) { if (c != null && c.moveToFirst()) present = true; } }
                if (present) survivors.put(id); else ids.add(id);
            }
            int rows = db.deleteIds("downloads", ids);
            call.resolve(new JSObject().put("deleted", rows).put("filesRemoved", files).put("survivors", survivors));
        } catch (Exception e) { call.reject(msg(e), e); }
    }

    // ---------------- clear browsing data ----------------
    /**
     * Clears history rows (SQL), the host WebView's HTTP cache/form data/HTTP-auth, and — in the isolated browser process
     * that really loads web pages — cookies (CookieManager.removeAllCookies + flush), WebStorage.deleteAllData, cache,
     * history, form data and the native browser's history. The host WebView's own cookies/localStorage are NOT wiped because
     * they hold this app's own data.
     */
    @PluginMethod
    public void clearBrowsingData(PluginCall call) {
        boolean history = call.getBoolean("history", true), site = call.getBoolean("siteData", true), cache = call.getBoolean("cache", true);
        new Thread(() -> {
            try {
                JSObject out = new JSObject();
                if (history) out.put("historyRows", db.clearHistory());
                if (cache) {
                    CountDownLatch l = new CountDownLatch(1);
                    new Handler(Looper.getMainLooper()).post(() -> {
                        try {
                            WebView wv = new WebView(getContext());
                            wv.clearCache(true); wv.clearHistory(); wv.clearFormData();
                            WebViewDatabase wdb = WebViewDatabase.getInstance(getContext());
                            wdb.clearFormData(); wdb.clearHttpAuthUsernamePassword();
                            wv.destroy();
                        } catch (Throwable ignored) { } finally { l.countDown(); }
                    });
                    l.await(10, TimeUnit.SECONDS);
                    out.put("hostCacheCleared", true);
                }
                final int[] code = {-1};
                final String[] err = {null};
                CountDownLatch done = new CountDownLatch(1);
                ResultReceiver rr = new ResultReceiver(new Handler(Looper.getMainLooper())) {
                    @Override protected void onReceiveResult(int resultCode, Bundle data) {
                        code[0] = resultCode; if (data != null) err[0] = data.getString("error"); done.countDown();
                    }
                };
                Intent i = new Intent(getContext(), IsolatedStorageCleanupService.class);
                i.putExtra(IsolatedStorageCleanupService.EXTRA_RESULT, rr);
                i.putExtra(IsolatedStorageCleanupService.EXTRA_MODE, "all");
                i.putExtra("history", history); i.putExtra("siteData", site); i.putExtra("cache", cache);
                getContext().startService(i);
                boolean finished = done.await(30, TimeUnit.SECONDS);
                out.put("browserProcessCleared", finished && code[0] == IsolatedStorageCleanupService.RESULT_OK);
                if (!finished) out.put("browserProcessError", "timed out"); else if (err[0] != null) out.put("browserProcessError", err[0]);
                call.resolve(out);
            } catch (Exception e) { call.reject(msg(e), e); }
        }, "b2-clear").start();
    }

    private static String req(PluginCall call, String key) {
        String v = call.getString(key);
        if (v == null || v.isEmpty()) throw new IllegalArgumentException("Missing " + key);
        return v;
    }

    private static String msg(Exception e) { return e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage(); }
}
