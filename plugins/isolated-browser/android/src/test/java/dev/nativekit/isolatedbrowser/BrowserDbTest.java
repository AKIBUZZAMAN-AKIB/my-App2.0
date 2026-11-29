package dev.nativekit.isolatedbrowser;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;

import androidx.test.core.app.ApplicationProvider;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

import java.io.File;
import java.nio.file.Files;
import java.util.Arrays;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class BrowserDbTest {
    private Context ctx;
    private BrowserDb db;

    @Before public void setUp() {
        ctx = ApplicationProvider.getApplicationContext();
        ctx.deleteDatabase("test.db");
        db = new BrowserDb(ctx, "test.db");
    }

    @After public void tearDown() { db.close(); ctx.deleteDatabase("test.db"); }

    private static JSONArray arr(Object... rows) throws Exception {
        JSONArray a = new JSONArray();
        for (Object r : rows) a.put(new JSONObject((String) r));
        return a;
    }

    @Test public void kvRoundTripAndRemove() throws Exception {
        db.kvSet("a", "1"); db.kvSet("a", "2"); db.kvSet("b", "x");
        assertEquals("2", db.kvAll().getString("a"));
        assertEquals(1, db.kvRemove("a"));
        assertFalse(db.kvAll().has("a"));
        assertEquals("x", db.kvAll().getString("b"));
    }

    @Test public void syncUpsertsKeepsOrderAndExtraFields() throws Exception {
        JSONObject r = db.sync("bookmarks", arr("{\"id\":\"1\",\"title\":\"A\",\"url\":\"https://a.com\",\"dial\":true,\"custom\":7}",
            "{\"id\":\"2\",\"title\":\"B\",\"url\":\"https://b.com\",\"folder\":\"f1\",\"dial\":false}"));
        assertEquals(2, r.getInt("remaining"));
        JSONArray out = db.list("bookmarks");
        assertEquals("1", out.getJSONObject(0).getString("id"));
        assertTrue(out.getJSONObject(0).getBoolean("dial"));
        assertEquals(7, out.getJSONObject(0).getInt("custom"));
        assertEquals("f1", out.getJSONObject(1).getString("folder"));
        assertFalse(out.getJSONObject(1).has("custom"));
    }

    @Test public void syncDeletesRowsMissingFromList() throws Exception {
        db.sync("searches", arr("{\"q\":\"one\"}", "{\"q\":\"two\"}", "{\"q\":\"three\"}"));
        JSONObject r = db.sync("searches", arr("{\"q\":\"two\"}"));
        assertEquals(2, r.getInt("deleted"));
        assertEquals(1, db.rowCount("searches"));
        assertEquals("two", db.list("searches").getJSONObject(0).getString("q"));
        db.sync("searches", new JSONArray());
        assertEquals(0, db.rowCount("searches"));
    }

    @Test public void privateTabsAreNeverWritten() throws Exception {
        db.sync("tabs", arr("{\"id\":\"t1\",\"title\":\"x\",\"url\":\"https://x.com\",\"priv\":false}", "{\"id\":\"t2\",\"title\":\"secret\",\"url\":\"https://secret.example\",\"priv\":true}"));
        assertEquals(1, db.rowCount("tabs"));
        assertEquals("t1", db.list("tabs").getJSONObject(0).getString("id"));
    }

    @Test public void deleteIdsAndClearAreVerified() throws Exception {
        db.sync("downloads", arr("{\"id\":\"d1\",\"name\":\"a.pdf\",\"dmId\":5}", "{\"id\":\"d2\",\"name\":\"b.pdf\"}", "{\"id\":\"d3\",\"name\":\"c.pdf\"}"));
        assertEquals(2, db.deleteIds("downloads", Arrays.asList("d1", "d3", "nope")));
        assertEquals(1, db.rowCount("downloads"));
        assertEquals(1, db.clearTable("downloads"));
        assertEquals(0, db.rowCount("downloads"));
    }

    @Test public void clearHistoryRemovesSearchesAndRecents() throws Exception {
        db.sync("searches", arr("{\"q\":\"s1\"}", "{\"q\":\"s2\"}"));
        db.sync("recents", arr("{\"url\":\"https://r.com\",\"title\":\"R\"}"));
        db.sync("bookmarks", arr("{\"id\":\"b\",\"url\":\"https://keep.com\"}"));
        assertEquals(3, db.clearHistory());
        assertEquals(0, db.rowCount("searches"));
        assertEquals(0, db.rowCount("recents"));
        assertEquals(1, db.rowCount("bookmarks")); // bookmarks are not history
    }

    @Test public void deletedTextIsGoneFromTheDatabaseFile() throws Exception {
        String secret = "SUPER-SECRET-SEARCH-TERM-12345";
        db.sync("searches", arr("{\"q\":\"" + secret + "\"}"));
        db.getWritableDatabase().close();
        File f = ctx.getDatabasePath("test.db");
        assertTrue(contains(f, secret)); // it really was written to disk
        db.sync("searches", new JSONArray());
        db.clearHistory();
        db.close();
        assertFalse("deleted search text still found in the db file", contains(f, secret));
        File wal = new File(f.getPath() + "-wal");
        assertFalse(wal.exists() && contains(wal, secret));
        File journal = new File(f.getPath() + "-journal");
        assertFalse(journal.exists() && contains(journal, secret));
    }

    @Test public void secureDeletePragmaIsOn() {
        try (Cursor c = db.getWritableDatabase().rawQuery("PRAGMA secure_delete", null)) { c.moveToFirst(); assertEquals(1, c.getInt(0)); }
        try (Cursor c = db.getWritableDatabase().rawQuery("PRAGMA journal_mode", null)) { c.moveToFirst(); assertEquals("delete", c.getString(0).toLowerCase()); }
    }

    @Test(expected = IllegalArgumentException.class) public void unknownTableIsRejected() throws Exception { db.sync("sqlite_master; DROP", new JSONArray()); }

    private static boolean contains(File f, String needle) throws Exception {
        return new String(Files.readAllBytes(f.toPath()), java.nio.charset.StandardCharsets.ISO_8859_1).contains(needle);
    }
}
