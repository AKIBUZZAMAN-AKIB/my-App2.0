package dev.nativekit.custom;

import android.content.Context;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Downloadable TinyASR language packs (Apache-2.0, Telegram Messenger).
 *
 * Packs live in filesDir/voice-packs/<packId>/, outside the agent workspace
 * so agent file tools cannot read or delete them. Downloads go to a .part
 * file, resume with HTTP Range when the server allows it, and are only
 * renamed into place after exact size + SHA-256 verification against the
 * pinned catalog below (mirrors bridge/voice-packs.ts; keep in sync).
 * A pack on disk does NOT by itself mean offline recognition: that also
 * needs the TinyASR engine library, reported by engineAvailable().
 */
final class VoicePackManager {
    interface Progress { void onProgress(String packId, long doneBytes, long totalBytes); }

    private static final String REVISION = "688bb321efd4609a4ff1378647faba0a6ce4e48e";
    private static final String BASE =
        "https://huggingface.co/TelegramMessenger/TinyASR/resolve/" + REVISION + "/models/";

    private static final class PackFile {
        final String name; final long size; final String sha256;
        PackFile(String name, long size, String sha256) { this.name = name; this.size = size; this.sha256 = sha256; }
    }
    private static final class Pack {
        final String id; final String label; final String[] languages; final PackFile[] files;
        Pack(String id, String label, String[] languages, PackFile[] files) {
            this.id = id; this.label = label; this.languages = languages; this.files = files;
        }
        long total() { long s = 0; for (PackFile f : files) s += f.size; return s; }
    }

    private static final PackFile VAD = new PackFile("silero_vad.onnx.gz", 1936861L,
        "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13");
    private static final Pack[] CATALOG = {
        new Pack("bn", "বাংলা (Bengali)", new String[]{"bn", "bn-BD", "bn-IN"}, new PackFile[]{
            new PackFile("bn.tzf.gz", 35834382L,
                "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791"), VAD}),
        new Pack("en-es-it-pt", "English (plus Spanish, Italian, Portuguese)",
            new String[]{"en", "en-US", "en-GB", "es", "it", "pt"}, new PackFile[]{
            new PackFile("en-es-it-pt.tzf.gz", 32201841L,
                "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20"), VAD}),
    };

    private final Context context;
    private final OkHttpClient http;

    VoicePackManager(Context context, OkHttpClient http) {
        this.context = context.getApplicationContext();
        this.http = http;
    }

    private File root() { return new File(context.getFilesDir(), "voice-packs"); }
    private File packDir(String packId) { return new File(root(), packId); }

    private static Pack find(String packId) {
        for (Pack p : CATALOG) if (p.id.equals(packId)) return p;
        return null;
    }

    /** True only when the TinyASR native library is bundled and loadable. */
    static boolean engineAvailable() {
        try {
            System.loadLibrary("tinyasr");
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    boolean isInstalled(Pack pack) {
        for (PackFile f : pack.files) {
            File file = new File(packDir(pack.id), f.name);
            if (!file.isFile() || file.length() != f.size) return false;
            try { if (!sha256(file).equals(f.sha256)) return false; }
            catch (Exception e) { return false; }
        }
        return true;
    }

    List<String> installedPackIds() {
        List<String> out = new ArrayList<>();
        for (Pack p : CATALOG) if (isInstalled(p)) out.add(p.id);
        return out;
    }

    JSONObject listJson() throws Exception {
        JSONArray packs = new JSONArray();
        for (Pack p : CATALOG) {
            JSONObject o = new JSONObject();
            o.put("id", p.id);
            o.put("label", p.label);
            JSONArray langs = new JSONArray();
            for (String l : p.languages) langs.put(l);
            o.put("languages", langs);
            o.put("sizeBytes", p.total());
            o.put("installed", isInstalled(p));
            packs.put(o);
        }
        JSONObject out = new JSONObject();
        out.put("packs", packs);
        out.put("engineAvailable", engineAvailable());
        out.put("revision", REVISION);
        return out;
    }

    /** Blocking; call on a background thread. Resumable, verified, atomic. */
    private static final java.util.Set<String> DOWNLOADING = java.util.concurrent.ConcurrentHashMap.newKeySet();

    void download(String packId, Progress progress) throws Exception {
        if (!DOWNLOADING.add(packId)) throw new IOException("This pack is already downloading");
        try { downloadLocked(packId, progress); } finally { DOWNLOADING.remove(packId); }
    }

    private void downloadLocked(String packId, Progress progress) throws Exception {
        Pack pack = find(packId);
        if (pack == null) throw new IOException("Unknown voice pack: " + packId);
        File dir = packDir(pack.id);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("Cannot create pack directory");
        long doneBefore = 0;
        for (PackFile f : pack.files) {
            File target = new File(dir, f.name);
            if (target.isFile() && target.length() == f.size && sha256(target).equals(f.sha256)) {
                doneBefore += f.size;
                continue;
            }
            File part = new File(dir, f.name + ".part");
            if (!(part.isFile() && part.length() == f.size)) {
            final long base = doneBefore;
            downloadFile(BASE + f.name, part, f.size, (done) -> {
                if (progress != null) progress.onProgress(pack.id, base + done, pack.total());
            });
            }
            if (part.length() != f.size) {
                throw new IOException("Download incomplete for " + f.name + " (" + part.length() + "/" + f.size + ")");
            }
            if (!sha256(part).equals(f.sha256)) {
                // Corrupt or tampered: never install, do not keep for resume.
                //noinspection ResultOfMethodCallIgnored
                part.delete();
                throw new IOException("Checksum mismatch for " + f.name + "; download discarded");
            }
            if (target.exists() && !target.delete()) throw new IOException("Cannot replace " + f.name);
            if (!part.renameTo(target)) throw new IOException("Cannot install " + f.name);
            doneBefore += f.size;
        }
        if (progress != null) progress.onProgress(pack.id, pack.total(), pack.total());
    }

    private interface FileProgress { void onProgress(long doneBytes); }

    private void downloadFile(String url, File part, long expectedSize, FileProgress progress) throws IOException {
        long have = part.isFile() ? part.length() : 0;
        if (have > expectedSize) { // stale oversized partial: start over
            //noinspection ResultOfMethodCallIgnored
            part.delete();
            have = 0;
        }
        Request.Builder req = new Request.Builder().url(url);
        if (have > 0) req.header("Range", "bytes=" + have + "-");
        try (Response res = http.newCall(req.build()).execute()) {
            if (!res.isSuccessful() && res.code() != 206) {
                throw new IOException("Download failed: HTTP " + res.code());
            }
            boolean append = have > 0 && res.code() == 206;
            if (!append) have = 0;
            ResponseBody body = res.body();
            if (body == null) throw new IOException("Download failed: empty response");
            try (InputStream in = body.byteStream();
                 FileOutputStream out = new FileOutputStream(part, append)) {
                byte[] buf = new byte[64 * 1024];
                long done = have;
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    done += n;
                    if (done > expectedSize) throw new IOException("Download larger than expected; aborting");
                    progress.onProgress(done);
                }
                out.flush();
            }
        }
    }

    boolean remove(String packId) {
        Pack pack = find(packId);
        if (pack == null) return false;
        File dir = packDir(pack.id);
        boolean ok = true;
        File[] files = dir.listFiles();
        if (files != null) for (File f : files) ok = f.delete() && ok;
        return dir.delete() && ok || !dir.exists();
    }

    static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) != -1) digest.update(buf, 0, n);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : digest.digest()) sb.append(String.format("%02x", b));
        return sb.toString();
    }
}
