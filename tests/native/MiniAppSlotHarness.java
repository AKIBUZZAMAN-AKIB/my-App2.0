package dev.nativekit.isolatedbrowser;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * Harness for tests/mini-app-slots.test.ts. One tab-separated command per line on stdin,
 * one result line out, against the real MiniAppSlotAllocator / MiniAppDataDirectories.
 *
 *   new      <count>                                      -> ok
 *   choose   <appId> <live> <session> <protected>         -> slot|reuse/new|evicted|session  (flags: 0/1 per slot, e.g. 010000)
 *   commit   <appId> <live> <session> <protected>         -> choose + assign; same output
 *   touch    <slot>                                       -> ok
 *   release  <slot>                                       -> ok
 *   owner    <slot>                                       -> appId or -
 *   suffix   <appId>                                      -> data directory suffix
 *   isolate  <appA> <appB>                                -> writes files for A, prints whether B's directories see any of them
 *   delete   <appId>                                      -> deleted|present
 */
public final class MiniAppSlotHarness {
    private static boolean[] flags(String value) {
        boolean[] out = new boolean[value.length()];
        for (int i = 0; i < value.length(); i++) out[i] = value.charAt(i) == '1';
        return out;
    }

    public static void main(String[] args) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        File root = Files.createTempDirectory("slots").toFile();
        File data = new File(root, "data");
        File cache = new File(root, "cache");
        data.mkdirs();
        cache.mkdirs();
        MiniAppSlotAllocator allocator = new MiniAppSlotAllocator(6);
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isEmpty()) continue;
            String[] p = line.split("\t", -1);
            try {
                switch (p[0]) {
                    case "new": allocator = new MiniAppSlotAllocator(Integer.parseInt(p[1])); System.out.println("ok"); break;
                    case "choose":
                    case "commit": {
                        MiniAppSlotAllocator.Decision d = allocator.choose(p[1], flags(p[2]), flags(p[3]), flags(p[4]));
                        if (p[0].equals("commit") && d.slot >= 0) {
                            if (d.reuse) allocator.touch(d.slot);
                            else { allocator.release(d.slot, null); allocator.assign(d.slot, p[1]); }
                        }
                        System.out.println(d);
                        break;
                    }
                    case "touch": allocator.touch(Integer.parseInt(p[1])); System.out.println("ok"); break;
                    case "release": allocator.release(Integer.parseInt(p[1]), null); System.out.println("ok"); break;
                    case "owner": { String o = allocator.ownerOf(Integer.parseInt(p[1])); System.out.println(o == null ? "-" : o); break; }
                    case "assign": allocator.assign(Integer.parseInt(p[1]), p[2]); System.out.println("ok"); break;
                    case "suffix": System.out.println(MiniAppDataDirectories.suffixFor(p[1])); break;
                    case "isolate": {
                        String a = MiniAppDataDirectories.suffixFor(p[1]);
                        String b = MiniAppDataDirectories.suffixFor(p[2]);
                        for (File dir : MiniAppDataDirectories.directoriesFor(data, cache, a)) {
                            new File(dir, "Default/Local Storage").mkdirs();
                            Files.write(new File(dir, "Default/Cookies").toPath(), "secret".getBytes(StandardCharsets.UTF_8));
                        }
                        boolean leak = false;
                        for (File dir : MiniAppDataDirectories.directoriesFor(data, cache, b)) leak |= dir.exists();
                        boolean distinct = !MiniAppDataDirectories.dataDirectory(data, a).equals(MiniAppDataDirectories.dataDirectory(data, b))
                            && !MiniAppDataDirectories.cacheDirectory(cache, a).equals(MiniAppDataDirectories.cacheDirectory(cache, b));
                        System.out.println((leak ? "leak" : "isolated") + "|" + (distinct ? "distinct" : "same"));
                        break;
                    }
                    case "symlink": {
                        // A symbolic link inside an app's directory pointing outside must not be followed.
                        String a = MiniAppDataDirectories.suffixFor(p[1]);
                        File outside = new File(root, "outside");
                        outside.mkdirs();
                        Files.write(new File(outside, "keep").toPath(), "x".getBytes(StandardCharsets.UTF_8));
                        File dir = MiniAppDataDirectories.dataDirectory(data, a);
                        dir.mkdirs();
                        Files.createSymbolicLink(new File(dir, "link").toPath(), outside.toPath());
                        MiniAppDataDirectories.deleteAppData(data, cache, p[1]);
                        System.out.println((new File(outside, "keep").exists() ? "kept" : "followed") + "|" + (dir.exists() ? "present" : "deleted"));
                        break;
                    }
                    case "legacy": {
                        for (int i = 0; i < 4; i++) for (File dir : MiniAppDataDirectories.directoriesFor(data, cache, MiniAppDataDirectories.legacySlotSuffix(i))) { dir.mkdirs(); Files.write(new File(dir, "f").toPath(), new byte[] {1}); }
                        boolean clean = MiniAppDataDirectories.purgeLegacySlotDirectories(data, cache);
                        boolean any = false;
                        for (int i = 0; i < 4; i++) for (File dir : MiniAppDataDirectories.directoriesFor(data, cache, MiniAppDataDirectories.legacySlotSuffix(i))) any |= dir.exists();
                        System.out.println((clean ? "clean" : "dirty") + "|" + (any ? "present" : "gone"));
                        break;
                    }
                    case "delete": {
                        MiniAppDataDirectories.deleteAppData(data, cache, p[1]);
                        boolean any = false;
                        for (File dir : MiniAppDataDirectories.directoriesFor(data, cache, MiniAppDataDirectories.suffixFor(p[1]))) any |= dir.exists();
                        System.out.println(any ? "present" : "deleted");
                        break;
                    }
                    default: System.out.println("unknown");
                }
            } catch (Exception error) {
                System.out.println("error:" + error.getClass().getSimpleName());
            }
        }
    }
}
