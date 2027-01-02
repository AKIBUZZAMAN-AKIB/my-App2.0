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
                System.loadLibrary("tinyasr");
                available = nativeVersion() > 0;
            } catch (Throwable t) {
                available = false;
            }
        }
        return available;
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
