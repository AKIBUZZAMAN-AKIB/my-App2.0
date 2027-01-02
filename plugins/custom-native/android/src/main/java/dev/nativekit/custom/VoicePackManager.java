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
 * needs the TinyASR engine library (libtinyasr.so slices built by the
 * tinyasr-engine workflow), reported by engineAvailable().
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
    private static Pack pack(String id, String label, String[] languages, long size, String sha256) {
        return new Pack(id, label, languages, new PackFile[]{new PackFile(id + ".tzf.gz", size, sha256), VAD});
    }

    // All 38 packs in the pinned TinyASR revision (mirrors bridge/voice-packs.ts).
    private static final Pack[] CATALOG = {
        pack("bn", "বাংলা (Bengali)", new String[]{"bn", "bn-BD", "bn-IN"}, 35834382L, "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791"),
        pack("en-es-it-pt", "English · Spanish · Italian · Portuguese", new String[]{"en", "en-US", "en-GB", "es", "it", "pt"}, 32201841L, "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20"),
        pack("am", "Amharic", new String[]{"am"}, 36730123L, "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827"),
        pack("ar", "Arabic", new String[]{"ar"}, 31288180L, "ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3"),
        pack("be", "Belarusian", new String[]{"be"}, 36771925L, "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744"),
        pack("bg-sr-hr-bs-sl-mk", "Bulgarian · Serbian · Croatian · Bosnian · Slovenian · Macedonian", new String[]{"bg", "sr", "hr", "bs", "sl", "mk"}, 36792910L, "5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189"),
        pack("el", "Greek", new String[]{"el"}, 35845004L, "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361"),
        pack("en-fa", "English · Persian", new String[]{"en", "fa"}, 30111631L, "026ec5da9f9eede7619f2c18e1fe2766a389dd6368f998572d2edc7cb9e36411"),
        pack("en-km", "English · Khmer", new String[]{"en", "km"}, 30127841L, "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590"),
        pack("en-ru-uk", "English · Russian · Ukrainian", new String[]{"en", "ru", "uk"}, 33400935L, "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53"),
        pack("fa", "Persian", new String[]{"fa"}, 35815690L, "88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f"),
        pack("fr-de", "French · German", new String[]{"fr", "de"}, 32274593L, "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226"),
        pack("gu-bn-pa-si-or-as", "Gujarati · Bengali · Punjabi · Sinhala · Odia · Assamese", new String[]{"gu", "bn", "pa", "si", "or", "as"}, 38290793L, "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d"),
        pack("he", "Hebrew", new String[]{"he"}, 37799563L, "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365"),
        pack("hi-mr-ur", "Hindi · Marathi · Urdu", new String[]{"hi", "mr", "ur"}, 31845582L, "e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed"),
        pack("hu-fi-et", "Hungarian · Finnish · Estonian", new String[]{"hu", "fi", "et"}, 37774766L, "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353"),
        pack("id-ms", "Indonesian · Malay", new String[]{"id", "ms"}, 31307736L, "5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac"),
        pack("ja", "Japanese", new String[]{"ja"}, 38764152L, "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7"),
        pack("ka-hy", "Georgian · Armenian", new String[]{"ka", "hy"}, 36813389L, "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b"),
        pack("kk-ky", "Kazakh · Kyrgyz", new String[]{"kk", "ky"}, 37766858L, "9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12"),
        pack("ko", "Korean", new String[]{"ko"}, 37771646L, "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0"),
        pack("ku", "Kurdish", new String[]{"ku"}, 36787158L, "142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8"),
        pack("lt-lv", "Lithuanian · Latvian", new String[]{"lt", "lv"}, 36807639L, "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991"),
        pack("mn", "Mongolian", new String[]{"mn"}, 36715471L, "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295"),
        pack("my", "Burmese", new String[]{"my"}, 35838550L, "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce"),
        pack("nl-sv-no-da-is-af", "Dutch · Swedish · Norwegian · Danish · Icelandic · Afrikaans", new String[]{"nl", "sv", "no", "da", "is", "af"}, 38278216L, "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234"),
        pack("pl-cs-sk", "Polish · Czech · Slovak", new String[]{"pl", "cs", "sk"}, 31813763L, "66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd"),
        pack("ro-sq", "Romanian · Albanian", new String[]{"ro", "sq"}, 36809390L, "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91"),
        pack("ta-te-kn-ml", "Tamil · Telugu · Kannada · Malayalam", new String[]{"ta", "te", "kn", "ml"}, 38749394L, "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853"),
        pack("tg", "Tajik", new String[]{"tg"}, 36742394L, "362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69"),
        pack("th-lo", "Thai · Lao", new String[]{"th", "lo"}, 36804870L, "0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8"),
        pack("tk", "Turkmen", new String[]{"tk"}, 36778359L, "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967"),
        pack("tr-az", "Turkish · Azerbaijani", new String[]{"tr", "az"}, 31313496L, "8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78"),
        pack("tt-ba", "Tatar · Bashkir", new String[]{"tt", "ba"}, 37754681L, "3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052"),
        pack("uz", "Uzbek", new String[]{"uz"}, 34192838L, "28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546"),
        pack("vi", "Vietnamese", new String[]{"vi"}, 36794068L, "57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe"),
        pack("yue", "Cantonese", new String[]{"yue"}, 39728127L, "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e"),
        pack("zh", "Chinese", new String[]{"zh"}, 37248428L, "533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59"),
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
        return TinyAsrEngine.available();
    }

    /**
     * Unpacked model + VAD paths for the engine, gunzipping the verified
     * downloads on first use (tmp file + rename, so a killed unpack never
     * leaves a half model). Returns {modelPath, vadPath}.
     */
    String[] ensureUnpacked(String packId) throws Exception {
        Pack pack = find(packId);
        if (pack == null) throw new IOException("Unknown voice pack: " + packId);
        if (!isInstalled(pack)) throw new IOException("Voice pack is not downloaded: " + packId);
        String[] out = new String[pack.files.length];
        for (int i = 0; i < pack.files.length; i++) {
            PackFile f = pack.files[i];
            String plainName = f.name.endsWith(".gz") ? f.name.substring(0, f.name.length() - 3) : f.name;
            File plain = new File(packDir(pack.id), plainName);
            if (!plain.isFile() || plain.length() == 0) {
                File tmp = new File(packDir(pack.id), plainName + ".tmp");
                try (InputStream in = new java.util.zip.GZIPInputStream(
                        new FileInputStream(new File(packDir(pack.id), f.name)));
                     FileOutputStream fos = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) != -1) fos.write(buf, 0, n);
                    fos.flush();
                }
                if (plain.exists() && !plain.delete()) throw new IOException("Cannot replace " + plainName);
                if (!tmp.renameTo(plain)) throw new IOException("Cannot unpack " + plainName);
            }
            out[i] = plain.getAbsolutePath();
        }
        return out;
    }

    boolean isInstalled(Pack pack) {
        // Size check only, like iOS: the SHA-256 is verified at download time
        // before the file is moved into place, the pack directory is inside
        // the app sandbox (agent file tools cannot reach it), and hashing
        // every downloaded pack on each status/mic call would stall voice.
        for (PackFile f : pack.files) {
            File file = new File(packDir(pack.id), f.name);
            if (!file.isFile() || file.length() != f.size) return false;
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
