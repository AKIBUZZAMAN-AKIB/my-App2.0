package dev.nativekit.custom;

/**
 * JNI surface of the vendored TinyASR engine (libtinyasr.so, built by the
 * tinyasr-engine workflow from plugins/custom-native/tinyasr). When the
 * slice is not in the APK yet, available() is false and every caller must
 * fall back to the phone recognizer — never claim offline without it.
 */
final class TinyAsrEngine {
    private static Boolean available;

    static synchronized boolean available() {
        if (available == null) {
            try {
                if (!cpuSupported()) {
                    available = false;
                } else {
                    System.loadLibrary("tinyasr");
                    available = nativeVersion() > 0;
                }
            } catch (Throwable t) {
                available = false;
            }
        }
        return available;
    }

    /** The armeabi-v7a slice uses NEON kernels; never load it without NEON. */
    private static boolean cpuSupported() {
        String abi = android.os.Build.SUPPORTED_ABIS.length > 0 ? android.os.Build.SUPPORTED_ABIS[0] : "";
        if (!abi.equals("armeabi-v7a")) return true;
        try (java.io.BufferedReader reader = new java.io.BufferedReader(
                new java.io.FileReader("/proc/cpuinfo"))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.toLowerCase().contains("neon")) return true;
            }
        } catch (Exception ignored) { /* fall through */ }
        return false;
    }

    static int version() {
        return available() ? nativeVersion() : 0;
    }

    private static native int nativeVersion();
    static native long nativeLoad(String modelPath, String vadPath, String[] errOut);
    static native void nativeSetThreads(long models, int threads);
    static native void nativeFree(long models);
    static native long nativeSessionNew(long models, String lang, String[] errOut);
    static native String nativeSessionPush(long session, float[] pcm, int n);
    static native String nativeSessionFinish(long session);
    static native void nativeSessionFree(long session);
}
