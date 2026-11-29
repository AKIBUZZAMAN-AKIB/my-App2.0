package dev.nativekit.isolatedbrowser;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/**
 * SQLite store for the browser start page (history, bookmarks, folders, downloads, open tabs, settings).
 * Real tables with real columns; fields the schema does not know are kept in an "extra" JSON column
 * so a round trip never loses data. Deletion is a real SQL DELETE with PRAGMA secure_delete=ON
 * (freed pages are zeroed) followed by VACUUM, and every delete is verified with COUNT(*).
 * Journal mode is DELETE (no WAL), so removed rows cannot linger in a -wal file.
 */
public final class BrowserDb extends SQLiteOpenHelper {
    public static final String NAME = "nativekit_browser.db";
    static final int VERSION = 1;

    /** table -> columns as {name, type}; the first column is the primary key. T=text, I=integer, B=boolean. */
    static final Map<String, String[][]> TABLES = new LinkedHashMap<>();
    static {
        TABLES.put("searches", new String[][] {{"q", "T"}, {"ts", "I"}});
        TABLES.put("recents", new String[][] {{"url", "T"}, {"title", "T"}, {"ts", "I"}});
        TABLES.put("folders", new String[][] {{"id", "T"}, {"name", "T"}});
        TABLES.put("bookmarks", new String[][] {{"id", "T"}, {"title", "T"}, {"url", "T"}, {"folder", "T"}, {"dial", "B"}});
        TABLES.put("downloads", new String[][] {{"id", "T"}, {"name", "T"}, {"url", "T"}, {"size", "I"}, {"got", "I"}, {"status", "T"},
            {"mime", "T"}, {"time", "I"}, {"err", "T"}, {"path", "T"}, {"dmId", "I"}});
        TABLES.put("tabs", new String[][] {{"id", "T"}, {"title", "T"}, {"url", "T"}, {"q", "T"}, {"priv", "B"}});
    }

    public BrowserDb(Context context) { this(context, NAME); }

    public BrowserDb(Context context, String name) {
        super(context.getApplicationContext(), name, null, VERSION);
        setWriteAheadLoggingEnabled(false);
    }

    @Override public void onConfigure(SQLiteDatabase db) {
        super.onConfigure(db);
        try (Cursor c = db.rawQuery("PRAGMA secure_delete=ON", null)) { c.moveToFirst(); }
        // Android's default is PERSIST, which keeps old page images in the journal file; DELETE removes the journal after each commit.
        try (Cursor c = db.rawQuery("PRAGMA journal_mode=DELETE", null)) { c.moveToFirst(); }
    }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL)");
        for (Map.Entry<String, String[][]> t : TABLES.entrySet()) {
            StringBuilder sql = new StringBuilder("CREATE TABLE ").append(t.getKey()).append(" (");
            String[][] cols = t.getValue();
            for (int i = 0; i < cols.length; i++) {
                if (i > 0) sql.append(", ");
                sql.append(cols[i][0]).append(cols[i][1].equals("T") ? " TEXT" : " INTEGER");
                if (i == 0) sql.append(" PRIMARY KEY NOT NULL");
            }
            sql.append(", pos INTEGER NOT NULL DEFAULT 0, extra TEXT)");
            db.execSQL(sql.toString());
        }
    }

    @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) { /* v1 only */ }

    // ---------- key/value (settings) ----------
    public void kvSet(String key, String value) {
        ContentValues cv = new ContentValues();
        cv.put("k", key); cv.put("v", value);
        getWritableDatabase().insertWithOnConflict("kv", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    /** @return rows removed (verified: the key is gone afterwards). */
    public int kvRemove(String key) {
        SQLiteDatabase db = getWritableDatabase();
        int n = db.delete("kv", "k=?", new String[] {key});
        if (count(db, "kv", "k=?", key) != 0) throw new IllegalStateException("kv key still present after delete");
        return n;
    }

    public JSONObject kvAll() throws JSONException {
        JSONObject out = new JSONObject();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT k, v FROM kv", null)) {
            while (c.moveToNext()) out.put(c.getString(0), c.getString(1));
        }
        return out;
    }

    // ---------- tables ----------
    public JSONArray list(String table) throws JSONException {
        String[][] cols = spec(table);
        JSONArray out = new JSONArray();
        try (Cursor c = getReadableDatabase().rawQuery("SELECT * FROM " + table + " ORDER BY pos ASC", null)) {
            while (c.moveToNext()) {
                JSONObject row = new JSONObject();
                String extra = c.getString(c.getColumnIndexOrThrow("extra"));
                if (extra != null) {
                    JSONObject ex = new JSONObject(extra);
                    for (Iterator<String> it = ex.keys(); it.hasNext();) { String k = it.next(); row.put(k, ex.get(k)); }
                }
                for (String[] col : cols) {
                    int i = c.getColumnIndexOrThrow(col[0]);
                    if (c.isNull(i)) continue;
                    switch (col[1]) {
                        case "I": row.put(col[0], c.getLong(i)); break;
                        case "B": row.put(col[0], c.getInt(i) != 0); break;
                        default: row.put(col[0], c.getString(i));
                    }
                }
                out.put(row);
            }
        }
        return out;
    }

    /**
     * Makes the table equal to {@code rows}: upserts every row in order and SQL-DELETEs every row that is not in the list.
     * Returns {written, deleted, remaining}; throws if COUNT(*) afterwards differs from the number of distinct rows.
     */
    public JSONObject sync(String table, JSONArray rows) throws JSONException {
        String[][] cols = spec(table);
        SQLiteDatabase db = getWritableDatabase();
        Set<String> keep = new HashSet<>();
        int written = 0, deleted = 0;
        db.beginTransaction();
        try {
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.optJSONObject(i);
                if (row == null) continue;
                String pk = row.optString(cols[0][0], "");
                if (pk.isEmpty()) continue;
                if (table.equals("tabs") && row.optBoolean("priv", false)) continue; // private tabs never touch disk
                ContentValues cv = new ContentValues();
                JSONObject extra = new JSONObject();
                Set<String> known = new HashSet<>();
                for (String[] col : cols) {
                    known.add(col[0]);
                    if (!row.has(col[0]) || row.isNull(col[0])) { cv.putNull(col[0]); continue; }
                    switch (col[1]) {
                        case "I": cv.put(col[0], row.optLong(col[0])); break;
                        case "B": cv.put(col[0], row.optBoolean(col[0]) ? 1 : 0); break;
                        default: cv.put(col[0], String.valueOf(row.get(col[0])));
                    }
                }
                for (Iterator<String> it = row.keys(); it.hasNext();) { String k = it.next(); if (!known.contains(k)) extra.put(k, row.get(k)); }
                cv.put("pos", i);
                cv.put("extra", extra.length() == 0 ? null : extra.toString());
                db.insertWithOnConflict(table, null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                keep.add(pk);
                written++;
            }
            Set<String> gone = new HashSet<>();
            try (Cursor c = db.rawQuery("SELECT " + cols[0][0] + " FROM " + table, null)) {
                while (c.moveToNext()) if (!keep.contains(c.getString(0))) gone.add(c.getString(0));
            }
            for (String pk : gone) deleted += db.delete(table, cols[0][0] + "=?", new String[] {pk});
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        long remaining = count(db, table, null);
        if (remaining != keep.size()) throw new IllegalStateException(table + ": expected " + keep.size() + " rows after sync, found " + remaining);
        if (deleted > 0) vacuum(db);
        return new JSONObject().put("written", written).put("deleted", deleted).put("remaining", remaining);
    }

    /** Deletes the given primary keys; returns how many rows were removed (verified with COUNT). */
    public int deleteIds(String table, Iterable<String> ids) {
        String[][] cols = spec(table);
        SQLiteDatabase db = getWritableDatabase();
        int n = 0;
        db.beginTransaction();
        try {
            for (String id : ids) n += db.delete(table, cols[0][0] + "=?", new String[] {id});
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
        for (String id : ids) if (count(db, table, cols[0][0] + "=?", id) != 0) throw new IllegalStateException("row still present: " + id);
        if (n > 0) vacuum(db);
        return n;
    }

    /** DELETE FROM table, verified empty. Returns rows removed. */
    public int clearTable(String table) {
        spec(table);
        SQLiteDatabase db = getWritableDatabase();
        int n = db.delete(table, null, null);
        if (count(db, table, null) != 0) throw new IllegalStateException(table + " not empty after DELETE");
        vacuum(db);
        return n;
    }

    /** History = searches + recents. Returns total rows removed. */
    public int clearHistory() { return clearTable("searches") + clearTable("recents"); }

    public long rowCount(String table) { spec(table); return count(getReadableDatabase(), table, null); }

    public static void vacuum(SQLiteDatabase db) { db.execSQL("VACUUM"); }

    private static long count(SQLiteDatabase db, String table, String where, String... args) {
        try (Cursor c = db.rawQuery("SELECT COUNT(*) FROM " + table + (where == null ? "" : " WHERE " + where), args)) {
            c.moveToFirst();
            return c.getLong(0);
        }
    }

    private static String[][] spec(String table) {
        String[][] cols = TABLES.get(table);
        if (cols == null) throw new IllegalArgumentException("Unknown table " + table);
        return cols;
    }
}
