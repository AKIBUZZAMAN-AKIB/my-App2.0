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
        "networkInformation",
        "storageManager",
        "fileSystemAccess",
        "webPush",
        "backgroundSync",
        "speechRecognition",
        "speechSynthesis",
        "wakeLock",
        "mediaSession",
        "screenOrientation",
        "pictureInPicture",
        "nfc",
        "clipboardRead",
        "contactPicker",
        "badging",
        "barcodeDetector",
        "shareTarget",
        "bluetooth",
        "serial",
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
        methods.put("backgroundSync.getTags", "backgroundSync");
        methods.put("backgroundSync.register", "backgroundSync");
        methods.put("backgroundSync.unregister", "backgroundSync");
        methods.put("badging.clear", "badging");
        methods.put("badging.set", "badging");
        methods.put("barcodeDetector.detect", "barcodeDetector");
        methods.put("bluetooth.connect", "bluetooth");
        methods.put("bluetooth.disconnect", "bluetooth");
        methods.put("bluetooth.forget", "bluetooth");
        methods.put("bluetooth.getAvailability", "bluetooth");
        methods.put("bluetooth.getCharacteristics", "bluetooth");
        methods.put("bluetooth.getPrimaryServices", "bluetooth");
        methods.put("bluetooth.readValue", "bluetooth");
        methods.put("bluetooth.requestDevice", "bluetooth");
        methods.put("bluetooth.startNotifications", "bluetooth");
        methods.put("bluetooth.stopNotifications", "bluetooth");
        methods.put("bluetooth.writeValue", "bluetooth");
        methods.put("browser.open", "browser");
        methods.put("camera.getPhoto", "camera");
        methods.put("camera.pickImages", "camera");
        methods.put("clipboardRead.read", "clipboardRead");
        methods.put("contacts.select", "contactPicker");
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
        methods.put("fileSystem.getEntry", "fileSystemAccess");
        methods.put("fileSystem.list", "fileSystemAccess");
        methods.put("fileSystem.read", "fileSystemAccess");
        methods.put("fileSystem.release", "fileSystemAccess");
        methods.put("fileSystem.removeEntry", "fileSystemAccess");
        methods.put("fileSystem.requestPermission", "fileSystemAccess");
        methods.put("fileSystem.showDirectoryPicker", "fileSystemAccess");
        methods.put("fileSystem.showOpenFilePicker", "fileSystemAccess");
        methods.put("fileSystem.showSaveFilePicker", "fileSystemAccess");
        methods.put("fileSystem.write", "fileSystemAccess");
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
        methods.put("mediaSession.update", "mediaSession");
        methods.put("miniUI.get", "miniUI");
        methods.put("miniUI.list", "miniUI");
        methods.put("miniUI.publish", "miniUI");
        methods.put("miniUI.remove", "miniUI");
        methods.put("network.status", "networkStatus");
        methods.put("nfc.cancel", "nfc");
        methods.put("nfc.makeReadOnly", "nfc");
        methods.put("nfc.write", "nfc");
        methods.put("notifications.cancel", "notifications");
        methods.put("notifications.check", "notifications");
        methods.put("notifications.request", "notifications");
        methods.put("notifications.schedule", "notifications");
        methods.put("permissions.check", "permissions");
        methods.put("permissions.openAppSettings", "permissions");
        methods.put("permissions.requestCamera", "permissions");
        methods.put("permissions.requestLocation", "permissions");
        methods.put("permissions.requestNotifications", "permissions");
        methods.put("pictureInPicture.enter", "pictureInPicture");
        methods.put("pictureInPicture.exit", "pictureInPicture");
        methods.put("preferences.get", "preferences");
        methods.put("preferences.getJSON", "preferences");
        methods.put("preferences.remove", "preferences");
        methods.put("preferences.set", "preferences");
        methods.put("preferences.setJSON", "preferences");
        methods.put("screenOrientation.lock", "screenOrientation");
        methods.put("screenOrientation.unlock", "screenOrientation");
        methods.put("secureStorage.get", "secureStorage");
        methods.put("secureStorage.remove", "secureStorage");
        methods.put("secureStorage.set", "secureStorage");
        methods.put("serial.close", "serial");
        methods.put("serial.forget", "serial");
        methods.put("serial.getInfo", "serial");
        methods.put("serial.getPorts", "serial");
        methods.put("serial.open", "serial");
        methods.put("serial.requestPort", "serial");
        methods.put("serial.setSignals", "serial");
        methods.put("serial.write", "serial");
        methods.put("share.canShare", "sharing");
        methods.put("share.files", "shareFiles");
        methods.put("share.show", "sharing");
        methods.put("share.stage", "shareFiles");
        methods.put("shareTarget.files", "shareTarget");
        methods.put("shareTarget.read", "shareTarget");
        methods.put("speechRecognition.abort", "speechRecognition");
        methods.put("speechRecognition.stop", "speechRecognition");
        methods.put("speechSynthesis.cancel", "speechSynthesis");
        methods.put("speechSynthesis.getVoices", "speechSynthesis");
        methods.put("speechSynthesis.pause", "speechSynthesis");
        methods.put("speechSynthesis.resume", "speechSynthesis");
        methods.put("sqlite.close", "sqlite");
        methods.put("sqlite.delete", "sqlite");
        methods.put("sqlite.execute", "sqlite");
        methods.put("sqlite.open", "sqlite");
        methods.put("sqlite.query", "sqlite");
        methods.put("sqlite.run", "sqlite");
        methods.put("storageManager.estimate", "storageManager");
        methods.put("storageManager.persist", "storageManager");
        methods.put("storageManager.persisted", "storageManager");
        methods.put("transfer.download", "fileTransfer");
        methods.put("transfer.upload", "fileTransfer");
        methods.put("voice.choosePack", "speechRecognition");
        methods.put("voice.status", "speechRecognition");
        methods.put("wakeLock.release", "wakeLock");
        methods.put("wakeLock.request", "wakeLock");
        methods.put("webPush.getSubscription", "webPush");
        methods.put("webPush.subscribe", "webPush");
        methods.put("webPush.unsubscribe", "webPush");
        METHODS = Collections.unmodifiableMap(methods);
        Map<String, String> subscriptions = new HashMap<>();
        subscriptions.put("alarms.fired", "alarms");
        subscriptions.put("app.stateChange", "appInfo");
        subscriptions.put("apps.message", "messaging");
        subscriptions.put("backgroundLocation.location", "backgroundLocation");
        subscriptions.put("backgroundSync.sync", "backgroundSync");
        subscriptions.put("bluetooth.events", "bluetooth");
        subscriptions.put("http.stream", "http");
        subscriptions.put("location.watch", "location");
        subscriptions.put("mediaSession.actions", "mediaSession");
        subscriptions.put("network.change", "networkStatus");
        subscriptions.put("networkInformation.change", "networkInformation");
        subscriptions.put("nfc.scan", "nfc");
        subscriptions.put("notifications.action", "notifications");
        subscriptions.put("notifications.received", "notifications");
        subscriptions.put("pictureInPicture.changes", "pictureInPicture");
        subscriptions.put("push.action", "pushNotifications");
        subscriptions.put("push.received", "pushNotifications");
        subscriptions.put("serial.data", "serial");
        subscriptions.put("speechRecognition.session", "speechRecognition");
        subscriptions.put("speechSynthesis.utterance", "speechSynthesis");
        subscriptions.put("webPush.message", "webPush");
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
        prompt.add("networkInformation");
        prompt.add("storageManager");
        prompt.add("fileSystemAccess");
        prompt.add("webPush");
        prompt.add("backgroundSync");
        prompt.add("speechRecognition");
        prompt.add("speechSynthesis");
        prompt.add("wakeLock");
        prompt.add("mediaSession");
        prompt.add("screenOrientation");
        prompt.add("pictureInPicture");
        prompt.add("nfc");
        prompt.add("clipboardRead");
        prompt.add("contactPicker");
        prompt.add("badging");
        prompt.add("barcodeDetector");
        prompt.add("shareTarget");
        prompt.add("bluetooth");
        prompt.add("serial");
        PROMPT_BY_DEFAULT = Collections.unmodifiableSet(prompt);
        java.util.Set<String> webApi = new java.util.HashSet<>();
        webApi.add("shareFiles");
        webApi.add("networkInformation");
        webApi.add("storageManager");
        webApi.add("fileSystemAccess");
        webApi.add("webPush");
        webApi.add("backgroundSync");
        webApi.add("speechRecognition");
        webApi.add("speechSynthesis");
        webApi.add("wakeLock");
        webApi.add("mediaSession");
        webApi.add("screenOrientation");
        webApi.add("pictureInPicture");
        webApi.add("nfc");
        webApi.add("clipboardRead");
        webApi.add("contactPicker");
        webApi.add("badging");
        webApi.add("barcodeDetector");
        webApi.add("shareTarget");
        webApi.add("bluetooth");
        webApi.add("serial");
        WEB_API = Collections.unmodifiableSet(webApi);
        java.util.Set<String> handle = new java.util.HashSet<>();
        handle.add("share.stage");
        handle.add("storageManager.estimate");
        handle.add("storageManager.persisted");
        handle.add("fileSystem.read");
        handle.add("fileSystem.write");
        handle.add("fileSystem.list");
        handle.add("fileSystem.getEntry");
        handle.add("fileSystem.removeEntry");
        handle.add("fileSystem.requestPermission");
        handle.add("fileSystem.release");
        handle.add("webPush.getSubscription");
        handle.add("webPush.unsubscribe");
        handle.add("events.webPush.message");
        handle.add("backgroundSync.getTags");
        handle.add("backgroundSync.unregister");
        handle.add("events.backgroundSync.sync");
        handle.add("speechRecognition.stop");
        handle.add("speechRecognition.abort");
        handle.add("voice.status");
        handle.add("speechSynthesis.getVoices");
        handle.add("speechSynthesis.cancel");
        handle.add("speechSynthesis.pause");
        handle.add("speechSynthesis.resume");
        handle.add("wakeLock.release");
        handle.add("mediaSession.update");
        handle.add("screenOrientation.unlock");
        handle.add("pictureInPicture.exit");
        handle.add("events.pictureInPicture.changes");
        handle.add("nfc.cancel");
        handle.add("badging.clear");
        handle.add("shareTarget.files");
        handle.add("shareTarget.read");
        handle.add("bluetooth.connect");
        handle.add("bluetooth.disconnect");
        handle.add("bluetooth.getPrimaryServices");
        handle.add("bluetooth.getCharacteristics");
        handle.add("bluetooth.readValue");
        handle.add("bluetooth.writeValue");
        handle.add("bluetooth.startNotifications");
        handle.add("bluetooth.stopNotifications");
        handle.add("bluetooth.forget");
        handle.add("events.bluetooth.events");
        handle.add("serial.getPorts");
        handle.add("serial.getInfo");
        handle.add("serial.open");
        handle.add("serial.write");
        handle.add("serial.setSignals");
        handle.add("serial.close");
        handle.add("serial.forget");
        handle.add("events.serial.data");
        HANDLE = Collections.unmodifiableSet(handle);
        Map<String, String> prompts = new HashMap<>();
        prompts.put("backgroundSync.register", "Finish tasks once your device is back online");
        prompts.put("badging.set", "Show a badge on this app's icon");
        prompts.put("barcodeDetector.detect", "Scan images for barcodes and QR codes");
        prompts.put("bluetooth.getAvailability", "Check whether this device has Bluetooth");
        prompts.put("bluetooth.requestDevice", "Find and connect to a Bluetooth device you pick");
        prompts.put("clipboardRead.read", "Read the text you copied to the clipboard");
        prompts.put("contacts.select", "Let you pick a contact to share with this app");
        prompts.put("events.mediaSession.actions", "Show media controls on your lock screen and notification shade");
        prompts.put("events.networkInformation.change", "See your connection type, estimated speed and data-saver setting");
        prompts.put("events.nfc.scan", "Read NFC tags you hold to your device");
        prompts.put("events.speechRecognition.session", "Use the microphone to turn what you say into text");
        prompts.put("events.speechSynthesis.utterance", "Read text aloud with the device voice");
        prompts.put("fileSystem.showDirectoryPicker", "Open a folder you pick on this device, with everything in it");
        prompts.put("fileSystem.showOpenFilePicker", "Open files you pick on this device");
        prompts.put("fileSystem.showSaveFilePicker", "Save a file where you pick on this device");
        prompts.put("nfc.makeReadOnly", "Make an NFC tag you hold to your device permanently read-only");
        prompts.put("nfc.write", "Write to an NFC tag you hold to your device");
        prompts.put("pictureInPicture.enter", "Play video in a floating picture-in-picture window");
        prompts.put("screenOrientation.lock", "Lock your screen orientation while this app is open");
        prompts.put("serial.requestPort", "Connect to a USB serial device you pick");
        prompts.put("share.files", "Share files from this app through the system share sheet");
        prompts.put("storageManager.persist", "Keep this app's data on this device until you remove it");
        prompts.put("voice.choosePack", "Choose the voice language pack for this app");
        prompts.put("wakeLock.request", "Keep your screen on while this app is open");
        prompts.put("webPush.subscribe", "Receive push messages from its server");
        PROMPTS = Collections.unmodifiableMap(prompts);
    }

    private MiniAppMethodCapabilities() {}
}
