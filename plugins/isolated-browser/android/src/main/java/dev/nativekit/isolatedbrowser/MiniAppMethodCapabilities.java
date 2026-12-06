package dev.nativekit.isolatedbrowser;

import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

/** GENERATED from bridge/mini-app-native-policy.ts by scripts/gen-mini-app-policy-tables.mts. Do not edit by hand. */
final class MiniAppMethodCapabilities {
    static final String[] CAPABILITIES = new String[] {
        "permissions",
        "http",
        "camera",
        "location",
        "backgroundLocation",
        "haptics",
        "notifications",
        "alarms",
        "background",
        "preferences",
        "secureStorage",
        "sqlite",
        "filesystem",
        "fileTransfer",
        "browser",
        "sharing",
        "networkStatus",
        "appInfo",
        "pushNotifications",
        "miniUI",
        "floatingUI",
        "homeWidget",
        "identity",
        "messaging",
        "dataSharing",
        "microphone",
        "cameraCapture",
        "geolocation",
        "fileChooser",
        "shareFiles",
    };

    static final Map<String, String> METHODS;
    static final Map<String, String> SUBSCRIPTIONS;
    /** Methods decided under an argument-derived key: method -> "identity" | "message" | "share" | "sread" | "swrite". */
    static final Map<String, String> KEYED;
    static final java.util.Set<String> CONTROL;
    /** Web-platform permission policy keys (web.*) -> capability. Decided by the host only; never broker methods. */
    static final Map<String, String> WEB_PERMISSIONS;
    /** Capabilities that start at ask even when not requested (never at allow). */
    static final java.util.Set<String> PROMPT_BY_DEFAULT;
    /** Web-platform API capabilities: own-origin only, prompt by default. */
    static final java.util.Set<String> WEB_API;
    /** Handle policy keys: no prompt, but still refused when blocked or disabled. */
    static final java.util.Set<String> HANDLE;
    /** Trusted-prompt text for web-platform entry calls (policy key -> text). */
    static final Map<String, String> PROMPTS;

    static {
        Map<String, String> methods = new HashMap<>();
        methods.put("alarms.cancel", "alarms");
        methods.put("alarms.capabilities", "alarms");
        methods.put("alarms.list", "alarms");
        methods.put("alarms.requestExactAccess", "alarms");
        methods.put("alarms.requestFullScreenAccess", "alarms");
        methods.put("alarms.schedule", "alarms");
        methods.put("alarms.stop", "alarms");
        methods.put("app.info", "appInfo");
        methods.put("app.state", "appInfo");
        methods.put("apps.reply", "messaging");
        methods.put("apps.request", "messaging");
        methods.put("apps.send", "messaging");
        methods.put("background.checkPermissions", "background");
        methods.put("background.dispatch", "background");
        methods.put("background.requestPermissions", "background");
        methods.put("background.runSyncNow", "background");
        methods.put("backgroundLocation.start", "backgroundLocation");
        methods.put("backgroundLocation.status", "backgroundLocation");
        methods.put("backgroundLocation.stop", "backgroundLocation");
        methods.put("browser.open", "browser");
        methods.put("camera.getPhoto", "camera");
        methods.put("camera.pickImages", "camera");
        methods.put("data.createKey", "dataSharing");
        methods.put("data.listGrants", "dataSharing");
        methods.put("data.listKeys", "dataSharing");
        methods.put("data.listPublished", "dataSharing");
        methods.put("data.myGrants", "dataSharing");
        methods.put("data.publish", "dataSharing");
        methods.put("data.read", "dataSharing");
        methods.put("data.redeemKey", "dataSharing");
        methods.put("data.releaseGrant", "dataSharing");
        methods.put("data.revokeGrant", "dataSharing");
        methods.put("data.revokeKey", "dataSharing");
        methods.put("data.sharedDelete", "dataSharing");
        methods.put("data.sharedGet", "dataSharing");
        methods.put("data.sharedList", "dataSharing");
        methods.put("data.sharedSet", "dataSharing");
        methods.put("data.storeDelete", "dataSharing");
        methods.put("data.storeGet", "dataSharing");
        methods.put("data.storeList", "dataSharing");
        methods.put("data.storeSet", "dataSharing");
        methods.put("data.unpublish", "dataSharing");
        methods.put("filesystem.appendFile", "filesystem");
        methods.put("filesystem.deleteFile", "filesystem");
        methods.put("filesystem.mkdir", "filesystem");
        methods.put("filesystem.readFile", "filesystem");
        methods.put("filesystem.readdir", "filesystem");
        methods.put("filesystem.rmdir", "filesystem");
        methods.put("filesystem.stat", "filesystem");
        methods.put("filesystem.writeFile", "filesystem");
        methods.put("floatingUI.checkPermission", "floatingUI");
        methods.put("floatingUI.get", "floatingUI");
        methods.put("floatingUI.hide", "floatingUI");
        methods.put("floatingUI.list", "floatingUI");
        methods.put("floatingUI.publish", "floatingUI");
        methods.put("floatingUI.remove", "floatingUI");
        methods.put("floatingUI.requestPermission", "floatingUI");
        methods.put("floatingUI.show", "floatingUI");
        methods.put("haptics.impact", "haptics");
        methods.put("haptics.notification", "haptics");
        methods.put("haptics.vibrate", "haptics");
        methods.put("homeWidget.activate", "homeWidget");
        methods.put("homeWidget.get", "homeWidget");
        methods.put("homeWidget.list", "homeWidget");
        methods.put("homeWidget.publish", "homeWidget");
        methods.put("homeWidget.remove", "homeWidget");
        methods.put("homeWidget.requestPin", "homeWidget");
        methods.put("http.get", "http");
        methods.put("http.post", "http");
        methods.put("http.request", "http");
        methods.put("identity.getToken", "identity");
        methods.put("identity.request", "identity");
        methods.put("identity.status", "identity");
        methods.put("location.current", "location");
        methods.put("miniUI.get", "miniUI");
        methods.put("miniUI.list", "miniUI");
        methods.put("miniUI.publish", "miniUI");
        methods.put("miniUI.remove", "miniUI");
        methods.put("network.status", "networkStatus");
        methods.put("notifications.cancel", "notifications");
        methods.put("notifications.check", "notifications");
        methods.put("notifications.request", "notifications");
        methods.put("notifications.schedule", "notifications");
        methods.put("permissions.check", "permissions");
        methods.put("permissions.openAppSettings", "permissions");
        methods.put("permissions.requestCamera", "permissions");
        methods.put("permissions.requestLocation", "permissions");
        methods.put("permissions.requestNotifications", "permissions");
        methods.put("preferences.get", "preferences");
        methods.put("preferences.getJSON", "preferences");
        methods.put("preferences.remove", "preferences");
        methods.put("preferences.set", "preferences");
        methods.put("preferences.setJSON", "preferences");
        methods.put("secureStorage.get", "secureStorage");
        methods.put("secureStorage.remove", "secureStorage");
        methods.put("secureStorage.set", "secureStorage");
        methods.put("share.canShare", "sharing");
        methods.put("share.files", "shareFiles");
        methods.put("share.show", "sharing");
        methods.put("sqlite.close", "sqlite");
        methods.put("sqlite.delete", "sqlite");
        methods.put("sqlite.execute", "sqlite");
        methods.put("sqlite.open", "sqlite");
        methods.put("sqlite.query", "sqlite");
        methods.put("sqlite.run", "sqlite");
        methods.put("transfer.download", "fileTransfer");
        methods.put("transfer.upload", "fileTransfer");
        METHODS = Collections.unmodifiableMap(methods);
        Map<String, String> subscriptions = new HashMap<>();
        subscriptions.put("alarms.fired", "alarms");
        subscriptions.put("app.stateChange", "appInfo");
        subscriptions.put("apps.message", "messaging");
        subscriptions.put("backgroundLocation.location", "backgroundLocation");
        subscriptions.put("http.stream", "http");
        subscriptions.put("location.watch", "location");
        subscriptions.put("network.change", "networkStatus");
        subscriptions.put("notifications.action", "notifications");
        subscriptions.put("notifications.received", "notifications");
        subscriptions.put("push.action", "pushNotifications");
        subscriptions.put("push.received", "pushNotifications");
        SUBSCRIPTIONS = Collections.unmodifiableMap(subscriptions);
        Map<String, String> keyed = new HashMap<>();
        keyed.put("apps.request", "message");
        keyed.put("apps.send", "message");
        keyed.put("data.read", "share");
        keyed.put("data.sharedDelete", "swrite");
        keyed.put("data.sharedGet", "sread");
        keyed.put("data.sharedList", "sread");
        keyed.put("data.sharedSet", "swrite");
        keyed.put("identity.getToken", "identity");
        keyed.put("identity.request", "identity");
        KEYED = Collections.unmodifiableMap(keyed);
        java.util.Set<String> control = new java.util.HashSet<>();
        control.add("@capabilities");
        control.add("@unsubscribe");
        control.add("apps.reply");
        CONTROL = Collections.unmodifiableSet(control);
        Map<String, String> web = new HashMap<>();
        web.put("web.cameraCapture", "cameraCapture");
        web.put("web.fileChooser", "fileChooser");
        web.put("web.geolocation", "geolocation");
        web.put("web.microphone", "microphone");
        WEB_PERMISSIONS = Collections.unmodifiableMap(web);
        java.util.Set<String> prompt = new java.util.HashSet<>();
        prompt.add("microphone");
        prompt.add("cameraCapture");
        prompt.add("geolocation");
        prompt.add("fileChooser");
        prompt.add("shareFiles");
        PROMPT_BY_DEFAULT = Collections.unmodifiableSet(prompt);
        java.util.Set<String> webApi = new java.util.HashSet<>();
        webApi.add("shareFiles");
        WEB_API = Collections.unmodifiableSet(webApi);
        java.util.Set<String> handle = new java.util.HashSet<>();
        HANDLE = Collections.unmodifiableSet(handle);
        Map<String, String> prompts = new HashMap<>();
        prompts.put("share.files", "Share files from this app through the system share sheet");
        PROMPTS = Collections.unmodifiableMap(prompts);
    }

    private MiniAppMethodCapabilities() {}
}
