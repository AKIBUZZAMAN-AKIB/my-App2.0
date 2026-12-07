package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Item 4 (HOST process): File System Access on the Storage Access Framework.
 *
 * - Pickers: ACTION_OPEN_DOCUMENT (open), ACTION_CREATE_DOCUMENT (save),
 *   ACTION_OPEN_DOCUMENT_TREE (directory) through MiniAppActivityResultActivity. The grant of
 *   each picked root is taken persistable so it survives this process' activities, and given
 *   back by fsRelease when the mini-app session no longer holds a handle to it.
 * - Directory entries are document URIs built with the tree (buildDocumentUriUsingTree), so
 *   a child lookup stays inside the picked tree.
 * - Writes go to a cache file (cache/nativekit-fs/<writer>) and are copied over the document
 *   only by fsWriteCommit ("wt": truncate); fsWriteAbort deletes the cache file.
 * Disk work runs on one background thread; nothing here is reachable from a slot process.
 */
final class WebFileSystem {
    /**
     * Striped I/O: work on one document (or folder) always runs in order on one thread, while a
     * slow provider (a cloud folder) for one app does not hold up every other app's files.
     */
    static final int IO_STRIPES = 4;
    private static final ExecutorService[] stripes = new ExecutorService[IO_STRIPES];
    static {
        for (int i = 0; i < IO_STRIPES; i++) stripes[i] = Executors.newSingleThreadExecutor();
    }

    static int stripeFor(String key) {
        return ((key == null ? 0 : key.hashCode()) & 0x7fffffff) % IO_STRIPES;
    }

    private static ExecutorService ioFor(Uri uri) { return stripes[stripeFor(uri == null ? "" : uri.toString())]; }
    private static final Map<String, Writer> writers = new ConcurrentHashMap<>();

    private static final class Writer {
        final Uri uri; final File file; final long maxBytes;
        Writer(Uri uri, File file, long maxBytes) { this.uri = uri; this.file = file; this.maxBytes = maxBytes; }
    }

    private WebFileSystem() {}

    private static void fail(PluginCall call, String code, String message) { NativeKitWebPlatformPlugin.fail(call, code, message); }

    // ---- pickers -------------------------------------------------------------------------

    static void pick(Context context, PluginCall call) {
        String mode = call.getString("mode", "open");
        boolean multiple = Boolean.TRUE.equals(call.getBoolean("multiple", false));
        List<String> mimeTypes = new ArrayList<>();
        JSArray types = call.getArray("mimeTypes", new JSArray());
        for (int i = 0; types != null && i < types.length(); i++) {
            String type = types.optString(i, "");
            if (!type.isEmpty()) mimeTypes.add(type);
        }
        // A folder is read-only unless the page asked for mode 'readwrite': only then is write
        // access requested and persisted.
        boolean writeAccess = Boolean.TRUE.equals(call.getBoolean("writeAccess", false));
        Intent intent;
        if ("directory".equals(mode)) {
            intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | (writeAccess ? Intent.FLAG_GRANT_WRITE_URI_PERMISSION : 0));
            String initial = call.getString("initialUri", "");
            if (initial != null && !initial.isEmpty() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, Uri.parse(initial));
            }
        } else {
            intent = new Intent("save".equals(mode) ? Intent.ACTION_CREATE_DOCUMENT : Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            if (mimeTypes.size() == 1) intent.setType(mimeTypes.get(0));
            else {
                intent.setType("save".equals(mode) && !mimeTypes.isEmpty() ? mimeTypes.get(0) : "*/*");
                if (mimeTypes.size() > 1) intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toArray(new String[0]));
            }
            if ("save".equals(mode)) {
                String name = call.getString("suggestedName", "");
                intent.putExtra(Intent.EXTRA_TITLE, name == null || name.isEmpty() ? "Untitled" : name);
                intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            } else if (multiple) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            // requestPermission({ mode: 'readwrite' }) on an opened file re-opens the picker at it:
            // the user picking the same file again is the consent to write it.
            String initial = call.getString("initialUri", "");
            if (!"save".equals(mode) && initial != null && !initial.isEmpty() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, Uri.parse(initial));
            }
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        }
        MiniAppActivityResultActivity.launch(context, intent, (resultCode, data) -> {
            JSObject out = new JSObject();
            JSArray entries = new JSArray();
            out.put("entries", entries);
            if (resultCode != Activity.RESULT_OK || data == null) { call.resolve(out); return; }
            List<Uri> uris = new ArrayList<>();
            if (data.getClipData() != null) {
                for (int i = 0; i < data.getClipData().getItemCount(); i++) uris.add(data.getClipData().getItemAt(i).getUri());
            } else if (data.getData() != null) uris.add(data.getData());
            ContentResolver resolver = context.getContentResolver();
            int grantFlags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            // The tree picker grants write even when it was not asked for: keep read only then.
            if ("directory".equals(mode) && !writeAccess) grantFlags &= ~Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
            for (Uri picked : uris) {
                if (picked == null) continue;
                try {
                    resolver.takePersistableUriPermission(picked, grantFlags == 0 ? Intent.FLAG_GRANT_READ_URI_PERMISSION : grantFlags);
                    rememberGrant(context, picked, true);
                } catch (SecurityException ignored) { /* transient grant only */ }
                JSObject entry = new JSObject();
                if ("directory".equals(mode)) {
                    Uri doc = DocumentsContract.buildDocumentUriUsingTree(picked, DocumentsContract.getTreeDocumentId(picked));
                    entry.put("uri", doc.toString());
                    entry.put("kind", "directory");
                    entry.put("name", displayName(resolver, doc, "folder"));
                    entry.put("writable", (grantFlags & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0 && (flags(resolver, doc) & DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE) != 0);
                } else {
                    entry.put("uri", picked.toString());
                    entry.put("kind", "file");
                    entry.put("name", displayName(resolver, picked, "file"));
                    entry.put("writable", "save".equals(mode) || (flags(resolver, picked) & DocumentsContract.Document.FLAG_SUPPORTS_WRITE) != 0 && (grantFlags & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0);
                }
                entries.put(entry);
            }
            call.resolve(out);
        });
    }

    // ---- reads ---------------------------------------------------------------------------

    static void read(Context context, PluginCall call) {
        Uri uri = Uri.parse(call.getString("uri", ""));
        long offset = Math.max(0, call.getLong("offset", 0L));
        int length = Math.max(0, Math.min(1024 * 1024, call.getInt("length", 1024 * 1024)));
        ioFor(uri).execute(() -> {
            ContentResolver resolver = context.getContentResolver();
            try {
                byte[] buffer = new byte[length];
                int filled = readAt(resolver, uri, offset, buffer);
                if (filled < 0) { fail(call, "NOT_FOUND", "The file could not be opened"); return; }
                JSObject out = new JSObject();
                out.put("data", Base64.encodeToString(buffer, 0, filled, Base64.NO_WRAP));
                long size = size(resolver, uri);
                out.put("size", size >= 0 ? size : offset + filled);
                String type = resolver.getType(uri);
                out.put("type", type == null ? "" : type);
                out.put("lastModified", lastModified(resolver, uri));
                call.resolve(out);
            } catch (SecurityException error) {
                fail(call, "NOT_ALLOWED", "Access to the file was revoked");
            } catch (java.io.FileNotFoundException error) {
                fail(call, "NOT_FOUND", "The file no longer exists");
            } catch (Exception error) {
                fail(call, "NOT_READABLE", "The file could not be read");
            }
        });
    }

    /**
     * Reads up to buffer.length bytes at offset. A seekable descriptor (most providers) is read
     * with a positioned FileChannel read, so chunk N does not re-read chunks 0..N-1; a pipe
     * falls back to skipping. -1 when the provider returns no stream.
     */
    static int readAt(ContentResolver resolver, Uri uri, long offset, byte[] buffer) throws Exception {
        try (ParcelFileDescriptor descriptor = resolver.openFileDescriptor(uri, "r")) {
            if (descriptor != null && descriptor.getStatSize() >= 0) {
                try (FileInputStream stream = new FileInputStream(descriptor.getFileDescriptor())) {
                    java.nio.channels.FileChannel channel = stream.getChannel();
                    java.nio.ByteBuffer target = java.nio.ByteBuffer.wrap(buffer);
                    long position = offset;
                    while (target.hasRemaining()) {
                        int n = channel.read(target, position);
                        if (n < 0) break;
                        position += n;
                    }
                    return target.position();
                }
            }
        } catch (SecurityException | java.io.FileNotFoundException error) {
            throw error;
        } catch (Exception ignored) {
            // Not seekable: fall through to the stream.
        }
        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) return -1;
            long skipped = 0;
            while (skipped < offset) { long n = in.skip(offset - skipped); if (n <= 0) break; skipped += n; }
            int filled = 0;
            while (filled < buffer.length) { int n = in.read(buffer, filled, buffer.length - filled); if (n < 0) break; filled += n; }
            return filled;
        }
    }

    // ---- writes --------------------------------------------------------------------------

    private static File writerDir(Context context) {
        File dir = new File(context.getCacheDir(), "nativekit-fs");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return dir;
    }

    static void writeBegin(Context context, PluginCall call) {
        Uri uri = Uri.parse(call.getString("uri", ""));
        boolean keep = Boolean.TRUE.equals(call.getBoolean("keepExistingData", false));
        long maxBytes = call.getLong("maxBytes", 64L * 1024 * 1024);
        ioFor(uri).execute(() -> {
            String id = UUID.randomUUID().toString();
            File file = new File(writerDir(context), id);
            try {
                if (keep) {
                    try (InputStream in = context.getContentResolver().openInputStream(uri); OutputStream out = new java.io.FileOutputStream(file)) {
                        if (in == null) throw new java.io.FileNotFoundException();
                        byte[] buffer = new byte[64 * 1024]; long total = 0; int n;
                        while ((n = in.read(buffer)) > 0) { total += n; if (total > maxBytes) throw new IllegalStateException("too large"); out.write(buffer, 0, n); }
                    }
                } else if (!file.createNewFile()) throw new java.io.IOException("cache file");
                writers.put(id, new Writer(uri, file, maxBytes));
                JSObject out = new JSObject();
                out.put("writer", id);
                out.put("size", file.length());
                call.resolve(out);
            } catch (IllegalStateException error) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
                fail(call, "QUOTA", "The file is too large");
            } catch (SecurityException error) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
                fail(call, "NOT_ALLOWED", "Access to the file was revoked");
            } catch (Exception error) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
                fail(call, "INVALID_STATE", "The file could not be opened for writing");
            }
        });
    }

    static void writeChunk(PluginCall call) {
        Writer writer = writers.get(call.getString("writer", ""));
        if (writer == null) { fail(call, "INVALID_STATE", "The stream is closed"); return; }
        long position = Math.max(0, call.getLong("position", 0L));
        String data = call.getString("data", "");
        ioFor(writer.uri).execute(() -> {
            try {
                byte[] bytes = Base64.decode(data == null ? "" : data, Base64.DEFAULT);
                if (position + bytes.length > writer.maxBytes) { fail(call, "QUOTA", "The file would be too large"); return; }
                try (RandomAccessFile file = new RandomAccessFile(writer.file, "rw")) {
                    file.seek(position);
                    file.write(bytes);
                }
                JSObject out = new JSObject();
                out.put("size", writer.file.length());
                call.resolve(out);
            } catch (IllegalArgumentException error) {
                fail(call, "TYPE", "Write data must be base64");
            } catch (Exception error) {
                fail(call, "INVALID_STATE", "The write failed");
            }
        });
    }

    static void writeTruncate(PluginCall call) {
        Writer writer = writers.get(call.getString("writer", ""));
        if (writer == null) { fail(call, "INVALID_STATE", "The stream is closed"); return; }
        long size = Math.max(0, call.getLong("size", 0L));
        if (size > writer.maxBytes) { fail(call, "QUOTA", "The file would be too large"); return; }
        ioFor(writer.uri).execute(() -> {
            try (RandomAccessFile file = new RandomAccessFile(writer.file, "rw")) {
                file.setLength(size);
                call.resolve();
            } catch (Exception error) {
                fail(call, "INVALID_STATE", "The truncate failed");
            }
        });
    }

    static void writeCommit(Context context, PluginCall call) {
        Writer writer = writers.remove(call.getString("writer", ""));
        if (writer == null) { fail(call, "INVALID_STATE", "The stream is closed"); return; }
        ioFor(writer.uri).execute(() -> {
            ContentResolver resolver = context.getContentResolver();
            // The provider has no atomic replace, so the old content is kept in a backup first
            // and copied back when the write fails half way: the document is never left torn.
            File backup = new File(writer.file.getPath() + ".bak");
            boolean backedUp = false;
            try {
                backedUp = copyToFile(resolver, writer.uri, backup, writer.maxBytes);
                try {
                    copyFromFile(resolver, writer.file, writer.uri);
                } catch (Exception writeError) {
                    if (backedUp) { try { copyFromFile(resolver, backup, writer.uri); } catch (Exception ignored) { /* left as written */ } }
                    throw writeError;
                }
                call.resolve();
            } catch (SecurityException error) {
                fail(call, "NOT_ALLOWED", "Access to the file was revoked");
            } catch (java.io.FileNotFoundException error) {
                fail(call, "NOT_FOUND", "The file no longer exists");
            } catch (Exception error) {
                fail(call, "INVALID_STATE", "The file could not be written");
            } finally {
                //noinspection ResultOfMethodCallIgnored
                writer.file.delete();
                //noinspection ResultOfMethodCallIgnored
                backup.delete();
            }
        });
    }

    /** Copies the document into a cache file; false when it has no content or is larger than limit. */
    private static boolean copyToFile(ContentResolver resolver, Uri uri, File target, long limit) {
        try (InputStream in = resolver.openInputStream(uri); OutputStream out = new java.io.FileOutputStream(target)) {
            if (in == null) return false;
            byte[] buffer = new byte[64 * 1024]; int n; long total = 0;
            while ((n = in.read(buffer)) > 0) {
                total += n;
                if (total > limit) return false;
                out.write(buffer, 0, n);
            }
            return true;
        } catch (Exception error) {
            return false;
        }
    }

    private static void copyFromFile(ContentResolver resolver, File source, Uri uri) throws Exception {
        try (InputStream in = new FileInputStream(source); OutputStream out = resolver.openOutputStream(uri, "wt")) {
            if (out == null) throw new java.io.FileNotFoundException();
            byte[] buffer = new byte[64 * 1024]; int n;
            while ((n = in.read(buffer)) > 0) out.write(buffer, 0, n);
            out.flush();
            if (out instanceof FileOutputStream) ((FileOutputStream) out).getFD().sync();
        }
    }

    static void writeAbort(PluginCall call) {
        Writer writer = writers.remove(call.getString("writer", ""));
        if (writer != null) ioFor(writer.uri).execute(() -> {
            //noinspection ResultOfMethodCallIgnored
            writer.file.delete();
        });
        call.resolve();
    }

    // ---- directories ---------------------------------------------------------------------

    private static Uri treeOf(Uri documentUri) {
        return DocumentsContract.buildTreeDocumentUri(documentUri.getAuthority(), DocumentsContract.getTreeDocumentId(documentUri));
    }

    private static final String[] CHILD_COLUMNS = {
        DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_FLAGS,
    };

    /** Children of a directory document: [docId, name, isDir, flags]. */
    private static List<Object[]> children(ContentResolver resolver, Uri dir) {
        List<Object[]> out = new ArrayList<>();
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeOf(dir), DocumentsContract.getDocumentId(dir));
        try (Cursor cursor = resolver.query(childrenUri, CHILD_COLUMNS, null, null, null)) {
            while (cursor != null && cursor.moveToNext() && out.size() < 10_000) {
                out.add(new Object[] {
                    cursor.getString(0), cursor.getString(1),
                    DocumentsContract.Document.MIME_TYPE_DIR.equals(cursor.getString(2)), cursor.getInt(3),
                });
            }
        }
        return out;
    }

    /**
     * A short-lived cache of folder listings, so a page that opens many children of one folder
     * one by one (getFileHandle in a loop) does not query the provider for every name. Any
     * create or delete through this class drops the folder's entry; a list() always refreshes it.
     */
    static final long LISTING_TTL_MS = 3_000;
    private static final int LISTING_CACHE_SIZE = 32;
    private static final Map<String, Object[]> listings = java.util.Collections.synchronizedMap(new java.util.LinkedHashMap<String, Object[]>(16, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Object[]> eldest) { return size() > LISTING_CACHE_SIZE; }
    });

    @SuppressWarnings("unchecked")
    private static List<Object[]> cachedChildren(ContentResolver resolver, Uri dir) {
        String key = dir.toString();
        Object[] hit = listings.get(key);
        long now = android.os.SystemClock.uptimeMillis();
        if (hit != null && now - (Long) hit[0] < LISTING_TTL_MS) return (List<Object[]>) hit[1];
        List<Object[]> fresh = children(resolver, dir);
        listings.put(key, new Object[] { now, fresh });
        return fresh;
    }

    private static void invalidateListing(Uri dir) { listings.remove(dir.toString()); }

    static void list(Context context, PluginCall call) {
        Uri dir = Uri.parse(call.getString("uri", ""));
        ioFor(dir).execute(() -> {
            try {
                JSArray entries = new JSArray();
                List<Object[]> fresh = children(context.getContentResolver(), dir);
                listings.put(dir.toString(), new Object[] { android.os.SystemClock.uptimeMillis(), fresh });
                for (Object[] child : fresh) {
                    JSObject entry = new JSObject();
                    entry.put("name", child[1]);
                    entry.put("kind", Boolean.TRUE.equals(child[2]) ? "directory" : "file");
                    entries.put(entry);
                }
                JSObject out = new JSObject();
                out.put("entries", entries);
                call.resolve(out);
            } catch (SecurityException error) {
                fail(call, "NOT_ALLOWED", "Access to the folder was revoked");
            } catch (Exception error) {
                fail(call, "NOT_FOUND", "The folder could not be read");
            }
        });
    }

    static void getEntry(Context context, PluginCall call) {
        Uri dir = Uri.parse(call.getString("uri", ""));
        String name = call.getString("name", "");
        boolean wantDir = "directory".equals(call.getString("kind", "file"));
        boolean create = Boolean.TRUE.equals(call.getBoolean("create", false));
        ioFor(dir).execute(() -> {
            ContentResolver resolver = context.getContentResolver();
            try {
                Uri tree = treeOf(dir);
                for (Object[] child : cachedChildren(resolver, dir)) {
                    if (!name.equals(child[1])) continue;
                    if (Boolean.TRUE.equals(child[2]) != wantDir) { fail(call, "TYPE_MISMATCH", "The entry exists but is a " + (wantDir ? "file" : "directory")); return; }
                    int childFlags = (Integer) child[3];
                    JSObject out = new JSObject();
                    out.put("uri", DocumentsContract.buildDocumentUriUsingTree(tree, (String) child[0]).toString());
                    out.put("name", name);
                    out.put("writable", wantDir ? (childFlags & DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE) != 0 : (childFlags & DocumentsContract.Document.FLAG_SUPPORTS_WRITE) != 0);
                    call.resolve(out);
                    return;
                }
                if (!create) { fail(call, "NOT_FOUND", "A requested file or directory could not be found"); return; }
                String mime = wantDir ? DocumentsContract.Document.MIME_TYPE_DIR : guessMime(name);
                invalidateListing(dir);
                Uri created = DocumentsContract.createDocument(resolver, dir, mime, name);
                if (created == null) { fail(call, "NO_MODIFICATION", "The entry could not be created"); return; }
                JSObject out = new JSObject();
                out.put("uri", created.toString());
                out.put("name", displayName(resolver, created, name));
                out.put("writable", true);
                call.resolve(out);
            } catch (SecurityException error) {
                fail(call, "NOT_ALLOWED", "Access to the folder was revoked");
            } catch (Exception error) {
                fail(call, create ? "NO_MODIFICATION" : "NOT_FOUND", "The entry could not be opened");
            }
        });
    }

    static void removeEntry(Context context, PluginCall call) {
        Uri dir = Uri.parse(call.getString("uri", ""));
        String name = call.getString("name", "");
        boolean recursive = Boolean.TRUE.equals(call.getBoolean("recursive", false));
        ioFor(dir).execute(() -> {
            ContentResolver resolver = context.getContentResolver();
            try {
                Uri tree = treeOf(dir);
                invalidateListing(dir);
                for (Object[] child : children(resolver, dir)) {
                    if (!name.equals(child[1])) continue;
                    Uri target = DocumentsContract.buildDocumentUriUsingTree(tree, (String) child[0]);
                    if (Boolean.TRUE.equals(child[2]) && !recursive && !children(resolver, target).isEmpty()) {
                        fail(call, "INVALID_MODIFICATION", "The directory is not empty");
                        return;
                    }
                    invalidateListing(target);
                    if ((((Integer) child[3]) & DocumentsContract.Document.FLAG_SUPPORTS_DELETE) == 0 || !DocumentsContract.deleteDocument(resolver, target)) {
                        fail(call, "NO_MODIFICATION", "The entry could not be removed");
                        return;
                    }
                    call.resolve();
                    return;
                }
                fail(call, "NOT_FOUND", "A requested file or directory could not be found");
            } catch (SecurityException error) {
                fail(call, "NOT_ALLOWED", "Access to the folder was revoked");
            } catch (Exception error) {
                fail(call, "NO_MODIFICATION", "The entry could not be removed");
            }
        });
    }

    /** Gives back the persisted grants of picked roots the session no longer holds. */
    static void release(Context context, PluginCall call) {
        JSArray uris = call.getArray("uris", new JSArray());
        ContentResolver resolver = context.getContentResolver();
        for (int i = 0; uris != null && i < uris.length(); i++) {
            String text = uris.optString(i, "");
            if (text.isEmpty()) continue;
            Uri uri = Uri.parse(text);
            Uri grant = uri;
            try { if (DocumentsContract.isDocumentUri(context, uri) && isTreeDocument(uri)) grant = treeOf(uri); } catch (Exception ignored) { /* plain document */ }
            releaseGrant(resolver, grant);
            rememberGrant(context, grant, false);
        }
        call.resolve();
    }

    private static void releaseGrant(ContentResolver resolver, Uri grant) {
        try { resolver.releasePersistableUriPermission(grant, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION); } catch (SecurityException ignored) {
            try { resolver.releasePersistableUriPermission(grant, Intent.FLAG_GRANT_READ_URI_PERMISSION); } catch (SecurityException ignoredToo) { /* not persisted */ }
        }
    }

    private static final String GRANTS_PREFS = "nativekit-web-fs";
    private static final String GRANTS_KEY = "persistedGrants";

    /**
     * The persisted grants this class took, so a crash (no release() call) does not leave them
     * forever: cleanupStale() gives every one back at the next start. Other plugins' grants
     * (FolderAccess) are never touched.
     */
    private static synchronized void rememberGrant(Context context, Uri grant, boolean add) {
        android.content.SharedPreferences prefs = context.getSharedPreferences(GRANTS_PREFS, Context.MODE_PRIVATE);
        java.util.Set<String> grants = new java.util.HashSet<>(prefs.getStringSet(GRANTS_KEY, new java.util.HashSet<>()));
        boolean changed = add ? grants.add(grant.toString()) : grants.remove(grant.toString());
        if (changed) prefs.edit().putStringSet(GRANTS_KEY, grants).apply();
    }

    /**
     * Start-up cleanup after a crash: writer cache files no session owns any more, and the
     * persisted URI grants of sessions that never released them (handles never outlive the process).
     */
    static void cleanupStale(Context context) {
        Context app = context.getApplicationContext();
        stripes[0].execute(() -> {
            File[] stale = writerDir(app).listFiles();
            if (stale != null) for (File file : stale) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
            java.util.Set<String> grants;
            synchronized (WebFileSystem.class) {
                android.content.SharedPreferences prefs = app.getSharedPreferences(GRANTS_PREFS, Context.MODE_PRIVATE);
                grants = new java.util.HashSet<>(prefs.getStringSet(GRANTS_KEY, new java.util.HashSet<>()));
                prefs.edit().remove(GRANTS_KEY).apply();
            }
            ContentResolver resolver = app.getContentResolver();
            for (String grant : grants) releaseGrant(resolver, Uri.parse(grant));
        });
    }

    /** Drops every open writer (session or plugin teardown). */
    static void abortAll() {
        for (String id : new ArrayList<>(writers.keySet())) {
            Writer writer = writers.remove(id);
            if (writer != null) ioFor(writer.uri).execute(() -> {
                //noinspection ResultOfMethodCallIgnored
                writer.file.delete();
            });
        }
    }

    // ---- helpers -------------------------------------------------------------------------

    private static boolean isTreeDocument(Uri uri) {
        List<String> segments = uri.getPathSegments();
        return segments.size() >= 2 && "tree".equals(segments.get(0));
    }

    private static String guessMime(String name) {
        int dot = name.lastIndexOf('.');
        String ext = dot < 0 ? "" : name.substring(dot + 1).toLowerCase(java.util.Locale.ROOT);
        String mime = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return mime == null ? "application/octet-stream" : mime;
    }

    private static String displayName(ContentResolver resolver, Uri uri, String fallback) {
        try (Cursor cursor = resolver.query(uri, new String[] {OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) return cursor.getString(0);
        } catch (Exception ignored) { /* fallback */ }
        return fallback;
    }

    private static long size(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] {OpenableColumns.SIZE}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) return cursor.getLong(0);
        } catch (Exception ignored) { /* unknown */ }
        return -1;
    }

    private static long lastModified(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] {DocumentsContract.Document.COLUMN_LAST_MODIFIED}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) return cursor.getLong(0);
        } catch (Exception ignored) { /* unknown */ }
        return System.currentTimeMillis();
    }

    private static int flags(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] {DocumentsContract.Document.COLUMN_FLAGS}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) return cursor.getInt(0);
        } catch (Exception ignored) { /* unknown */ }
        return 0;
    }

}
