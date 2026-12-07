# R8 rules for the release build (app-size branch).
#
# Goal: shrink unused code from libraries without breaking any bridge.
#  - No obfuscation: every class, method and field keeps its real name, so
#    JavaScript bridges, JNA (UniFFI), JNI from the bundled .so files,
#    reflection and Class.forName all keep working.
#  - Every class of our own plugins and of the Capacitor/Cordova plugins that
#    the WebView calls is kept whole.

-dontobfuscate

# Keep the information crash reports and reflection need.
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,Exceptions,SourceFile,LineNumberTable,RuntimeVisible*Annotations,RuntimeVisibleParameterAnnotations,AnnotationDefault

# ---- Our own code -------------------------------------------------------------
# App module: MainActivity, BiometricGate, FileOpener and the mini-app widget slot
# providers (Widget_nativekit_miniapp_slot_01..08), which NativeKitWidgetPlugin
# resolves with Class.forName.
-keep class com.myapp.suite.** { *; }
# NativeKit plugins: isolated browser (WebFileSystem, WebBluetooth, WebSerial,
# proxy, NFC, TTS...), custom-native, widget.
-keep class dev.nativekit.** { *; }
# Native agent plugin + UniFFI bindings + JNA. The Rust engine is reached through
# JNA (UniFFI): Library interfaces, Structures and Callbacks are found by name.
-keep class com.t6x.plugins.nativeagent.** { *; }
-keep class uniffi.** { *; }
-keep class com.sun.jna.** { *; }
-keepclassmembers class * extends com.sun.jna.** { *; }
-keep class * implements com.sun.jna.Library { *; }
-keep class * implements com.sun.jna.Callback { *; }
-dontwarn java.awt.**
-dontwarn com.sun.jna.**

# ---- Capacitor / Cordova -------------------------------------------------------
# The WebView calls plugin methods by name (@PluginMethod), and plugins are
# registered through annotations.
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keep public class * extends com.getcapacitor.Plugin { *; }
-keep class com.capacitorjs.plugins.** { *; }
-keep class org.apache.cordova.** { *; }
-keep public class * extends org.apache.cordova.CordovaPlugin { *; }
# @capacitor-community/sqlite (+ SQLCipher, whose libsqlcipher.so calls Java by JNI)
-keep class com.getcapacitor.community.** { *; }
-keep class net.zetetic.** { *; }
# @capacitor/background-runner and its JS engine (libJSEngine.so /
# libandroid_js_engine.so call these classes through JNI by name).
-keep class io.ionic.** { *; }
# @capgo/capacitor-inappbrowser
-keep class ee.forgr.** { *; }

# ---- WebView JavaScript interfaces ------------------------------------------
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepclassmembers class * extends android.webkit.WebViewClient { *; }
-keepclassmembers class * extends android.webkit.WebChromeClient { *; }

# ---- General JNI / @Keep / enums / Parcelable ---------------------------------
-keepclasseswithmembernames,includedescriptorclasses class * {
    native <methods>;
}
-keep @androidx.annotation.Keep class * { *; }
-keepclassmembers class * {
    @androidx.annotation.Keep *;
}
-keepclassmembers enum * {
    public static **[] values();
    public static ** valueOf(java.lang.String);
}
-keepclassmembers class * implements android.os.Parcelable {
    public static final ** CREATOR;
}
-keepclassmembers class * implements java.io.Serializable {
    static final long serialVersionUID;
    private static final java.io.ObjectStreamField[] serialPersistentFields;
    private void writeObject(java.io.ObjectOutputStream);
    private void readObject(java.io.ObjectInputStream);
    java.lang.Object writeReplace();
    java.lang.Object readResolve();
}

# Optional dependencies that some libraries reference but never need on Android.
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn javax.annotation.**
-dontwarn org.slf4j.**
-dontwarn kotlinx.coroutines.debug.**
