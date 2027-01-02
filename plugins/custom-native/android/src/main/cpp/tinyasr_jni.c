/* JNI bridge to the vendored TinyASR engine (plugins/custom-native/tinyasr,
 * Apache-2.0). Built by .github/workflows/tinyasr-engine.yml into
 * libtinyasr.so per ABI; until that slice exists the library simply does
 * not load and voice honestly falls back to the phone recognizer. */
#include <jni.h>
#include <stdlib.h>
#include <string.h>
#include "tinyasr.h"

static void set_err(JNIEnv *env, jobjectArray err_out, const char *err) {
    if (!err_out || !err || !err[0]) return;
    jstring s = (*env)->NewStringUTF(env, err);
    if (s) (*env)->SetObjectArrayElement(env, err_out, 0, s);
}

JNIEXPORT jint JNICALL
Java_dev_nativekit_custom_TinyAsrEngine_nativeVersion(JNIEnv *env, jclass cls) {
    (void)env; (void)cls;
    return (jint)tinyasr_version();
}

JNIEXPORT jlong JNICALL
Java_dev_nativekit_custom_TinyAsrEngine_nativeLoad(JNIEnv *env, jclass cls,
                                                   jstring model_path, jstring vad_path,
                                                   jobjectArray err_out) {
    (void)cls;
    char err[512] = {0};
    const char *model = (*env)->GetStringUTFChars(env, model_path, NULL);
    const char *vad = (*env)->GetStringUTFChars(env, vad_path, NULL);
    tinyasr_models *m = (model && vad) ? tinyasr_load_file(model, vad, err, sizeof err) : NULL;
    if (model) (*env)->ReleaseStringUTFChars(env, model_path, model);
    if (vad) (*env)->ReleaseStringUTFChars(env, vad_path, vad);
    if (!m) set_err(env, err_out, err[0] ? err : "model load failed");
    return (jlong)(intptr_t)m;
}

JNIEXPORT void JNICALL
Java_dev_nativekit_custom_TinyAsrEngine_nativeSetThreads(JNIEnv *env, jclass cls,
                                                         jlong models, jint threads) {
    (void)env; (void)cls;
    tinyasr_set_threads((tinyasr_models *)(intptr_t)models, (uint32_t)threads);
}

JNIEXPORT void JNICALL
Java_dev_nativekit_custom_TinyAsrEngine_nativeFree(JNIEnv *env, jclass cls, jlong models) {
    (void)env; (void)cls;
    tinyasr_free((tinyasr_models *)(intptr_t)models);
}

JNIEXPORT jlong JNICALL
Java_dev_nativekit_custom_TinyAsrEngine_nativeSessionNew(JNIEnv *env, jclass cls,
                                                         jlong models, jstring lang,
                                                         jobjectArray err_out) {
    (void)cls;
    char err[512] = {0};
    const char *code = (*env)->GetStringUTFChars(env, lang, NULL);
    tinyasr_session *s = code
        ? tinyasr_session_new((tinyasr_models *)(intptr_t)models, code, NULL, 0, 0, err, sizeof err)
        : NULL;
    if (code) (*env)->ReleaseStringUTFChars(env, lang, code);
    if (!s) set_err(env, err_out, err[0] ? err : "session failed");
    return (jlong)(intptr_t)s;
}

JNIEXPORT jstring JNICALL
Java_dev_nativekit_custom_TinyAsrEngine_nativeSessionPush(JNIEnv *env, jclass cls,
                                                          jlong session, jfloatArray pcm, jint n) {
    (void)cls;
    if (!session || n <= 0) return (*env)->NewStringUTF(env, "[]");
    float *buf = malloc(sizeof(float) * (size_t)n);
    if (!buf) return (*env)->NewStringUTF(env, "[]");
    (*env)->GetFloatArrayRegion(env, pcm, 0, n, buf);
    const char *events = tinyasr_session_push((tinyasr_session *)(intptr_t)session, buf, (size_t)n);
    jstring out = (*env)->NewStringUTF(env, events ? events : "[]");
    free(buf);
    return out;
}

JNIEXPORT jstring JNICALL
Java_dev_nativekit_custom_TinyAsrEngine_nativeSessionFinish(JNIEnv *env, jclass cls, jlong session) {
    (void)cls;
    const char *events = session ? tinyasr_session_finish((tinyasr_session *)(intptr_t)session) : NULL;
    return (*env)->NewStringUTF(env, events ? events : "[]");
}

JNIEXPORT void JNICALL
Java_dev_nativekit_custom_TinyAsrEngine_nativeSessionFree(JNIEnv *env, jclass cls, jlong session) {
    (void)env; (void)cls;
    tinyasr_session_free((tinyasr_session *)(intptr_t)session);
}
