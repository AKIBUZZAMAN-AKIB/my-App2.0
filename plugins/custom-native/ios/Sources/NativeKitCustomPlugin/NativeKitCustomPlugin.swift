import Foundation
import Capacitor
import CoreLocation
import UIKit
import WebKit

@objc(NativeKitCustomPlugin)
public class NativeKitCustomPlugin: CAPPlugin, CAPBridgedPlugin, CLLocationManagerDelegate {
    public let identifier = "NativeKitCustomPlugin"
    public let jsName = "NativeKitCustom"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "checkAlarmCapabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestExactAlarmAccess", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestFullScreenIntentAccess", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scheduleAlarm", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelAlarm", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listAlarms", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopRinging", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startSSE", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopSSE", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureGet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureClear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCrashLog", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearCrashLog", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startBackgroundLocation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopBackgroundLocation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getBackgroundLocationStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getBufferedLocations", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearBufferedLocations", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAppSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderAdd", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderList", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderSetMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderListDir", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderStat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderRead", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderWrite", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderMkdir", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderDelete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderMove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderCopyToWorkspace", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderCopyFromWorkspace", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderCancelCopy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "folderFind", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voicePacksList", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voicePackDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voicePackRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voiceSessionStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voiceSessionStop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voiceSessionAbort", returnType: CAPPluginReturnPromise),
    ]

    private final class StreamHandle {
        let session: URLSession
        let task: URLSessionDataTask
        let delegate: NativeStreamDelegate
        init(session: URLSession, task: URLSessionDataTask, delegate: NativeStreamDelegate) {
            self.session = session; self.task = task; self.delegate = delegate
        }
    }

    private let secureStore = NativeKitSecureStore()
    private let alarmAdapter = NativeKitAlarmAdapter()
    private var streams: [String: StreamHandle] = [:]
    private var locationManager: CLLocationManager?
    private var maxLocationBuffer = 100
    private let locationDefaultsKey = "nativekit.buffered.locations"

    public override func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard let url = navigationAction.request.url, let bridge else { return nil }
        let config = bridge.config
        let sameOrigin = { (candidate: URL, base: URL) in
            candidate.scheme?.lowercased() == base.scheme?.lowercased()
                && candidate.host?.lowercased() == base.host?.lowercased()
                && candidate.port == base.port
        }
        let localAppURL = sameOrigin(url, config.serverURL) || sameOrigin(url, config.localURL)
        if localAppURL || url.absoluteString.lowercased() == "about:srcdoc" { return nil }
        let scheme = url.scheme?.lowercased()
        if (scheme == "http" || scheme == "https"),
           let host = url.host,
           config.shouldAllowNavigation(to: host) { return nil }
        // Prevent opaque App Browser frames from resetting their CSP through data/blob navigation,
        // making an unbrokered network request, or launching an external application. Trusted code
        // should use an explicit native API (for example the Browser plugin) for external navigation.
        return NSNumber(value: true)
    }

    @objc func checkAlarmCapabilities(_ call: CAPPluginCall) {
        alarmAdapter.capabilities { result in
            DispatchQueue.main.async { call.resolve(result) }
        }
    }

    @objc func requestExactAlarmAccess(_ call: CAPPluginCall) {
        // Resolves with the post-request capabilities (exact/alarmKit say
        // whether AlarmKit was really granted; denial falls back to
        // notification access instead of rejecting).
        alarmAdapter.requestAuthorization { result in
            DispatchQueue.main.async { call.resolve(result) }
        }
    }

    @objc func requestFullScreenIntentAccess(_ call: CAPPluginCall) {
        // iOS does not expose Android-style full-screen intent access;
        // AlarmKit's system alert is the equivalent on iOS 26+.
        call.resolve(["fullScreen": false])
    }

    @objc func scheduleAlarm(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let title = call.getString("title"), let at = call.getDouble("at") else {
            call.reject("id, title and numeric at are required"); return
        }
        var options: [String: Any] = [
            "id": id, "title": title, "at": at,
            "body": call.getString("body") ?? "",
            "repeatIntervalMinutes": call.getDouble("repeatIntervalMinutes") ?? 0,
            "fullScreen": call.getBool("fullScreen") ?? false,
            "sound": call.getString("sound") ?? "default",
            // Kept in the stored record so list/reconcile can tell alarms
            // from reminders, as on Android.
            "kind": call.getString("kind") ?? "alarm",
        ]
        if let extra = call.getObject("extra") { options["extra"] = extra }
        alarmAdapter.schedule(options: options) { result in
            DispatchQueue.main.async {
                switch result { case .success(let value): call.resolve(value); case .failure(let error): call.reject(error.localizedDescription, nil, error) }
            }
        }
    }

    @objc func cancelAlarm(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { call.reject("id is required"); return }
        do { try alarmAdapter.cancel(id: id); call.resolve() }
        catch { call.reject(error.localizedDescription, nil, error) }
    }

    @objc func listAlarms(_ call: CAPPluginCall) {
        alarmAdapter.list { alarms in
            DispatchQueue.main.async { call.resolve(["alarms": alarms]) }
        }
    }
    @objc func stopRinging(_ call: CAPPluginCall) { alarmAdapter.stop(id: call.getString("id")); call.resolve() }

    @objc func startSSE(_ call: CAPPluginCall) {
        // F4b: https, or http only to a local endpoint — enforced natively so
        // a bypassed JS gate cannot send caller headers in cleartext.
        guard let raw = call.getString("url"), let url = URL(string: raw),
              let host = url.host, !host.isEmpty,
              url.scheme?.lowercased() == "https"
                || (url.scheme?.lowercased() == "http" && isLocalStreamHost(host)) else {
            call.reject("Streams must use https (http only for a local endpoint)"); return
        }
        let id = call.getString("streamId") ?? UUID().uuidString
        let format = call.getString("format") ?? "sse"
        var request = URLRequest(url: url)
        request.httpMethod = call.getString("method") ?? "GET"
        request.timeoutInterval = 30
        if let headers = call.getObject("headers") {
            for (key, value) in headers { request.setValue(String(describing: value), forHTTPHeaderField: key) }
        }
        if format == "sse" && request.value(forHTTPHeaderField: "Accept") == nil { request.setValue("text/event-stream", forHTTPHeaderField: "Accept") }
        if let body = call.getString("body") { request.httpBody = body.data(using: .utf8) }

        let delegate = NativeStreamDelegate(streamId: id, format: format, allowRedirects: !(call.getBool("disableRedirects") ?? false))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 30
        configuration.timeoutIntervalForResource = 7 * 24 * 60 * 60
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        let task = session.dataTask(with: request)
        delegate.onData = { [weak self] value in
            var event = value; event["streamId"] = id
            DispatchQueue.main.async { self?.notifyListeners("nativeSSEData", data: event, retainUntilConsumed: true) }
        }
        delegate.onEnd = { [weak self] status in
            DispatchQueue.main.async {
                guard let self, self.streams.removeValue(forKey: id) != nil else { return }
                self.notifyListeners("nativeSSEEnd", data: ["streamId": id, "status": status as Any], retainUntilConsumed: true)
                session.finishTasksAndInvalidate()
            }
        }
        delegate.onError = { [weak self] message, status in
            DispatchQueue.main.async {
                guard let self, self.streams.removeValue(forKey: id) != nil else { return }
                self.notifyListeners("nativeSSEError", data: ["streamId": id, "message": message, "status": status as Any], retainUntilConsumed: true)
                session.invalidateAndCancel()
            }
        }
        streams[id] = StreamHandle(session: session, task: task, delegate: delegate)
        task.resume()
        call.resolve(["streamId": id])
    }

    @objc func stopSSE(_ call: CAPPluginCall) {
        guard let id = call.getString("streamId") else { call.reject("streamId is required"); return }
        if let handle = streams.removeValue(forKey: id) { handle.task.cancel(); handle.session.invalidateAndCancel() }
        call.resolve()
    }

    @objc func secureSet(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), let value = call.getString("value") else { call.reject("key and value are required"); return }
        do { try secureStore.set(key: key, value: value); call.resolve() } catch { call.reject("Secure storage write failed", nil, error) }
    }
    @objc func secureGet(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else { call.reject("key is required"); return }
        do { call.resolve(["value": try secureStore.get(key: key) as Any]) } catch { call.reject("Secure storage read failed", nil, error) }
    }
    @objc func secureRemove(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else { call.reject("key is required"); return }
        do { try secureStore.remove(key: key); call.resolve() } catch { call.reject("Secure storage delete failed", nil, error) }
    }
    @objc func secureClear(_ call: CAPPluginCall) {
        do { try secureStore.clear(); call.resolve() } catch { call.reject("Secure storage clear failed", nil, error) }
    }

    public override func load() {
        NativeKitCrashLog.install()
    }

    /// Local crash-log export, mirroring Android (audit F11 + Batch E):
    /// reads only the internal nk_crash.log (+ rotated .1), caps the text
    /// and re-applies redaction. Nothing is sent anywhere; the user copies
    /// or downloads it from Settings and chooses where it goes.
    @objc func getCrashLog(_ call: CAPPluginCall) {
        var text = ""
        var bytes = 0
        for name in ["nk_crash.log.1", "nk_crash.log"] {
            guard let url = NativeKitCrashLog.fileURL(name),
                  let data = try? Data(contentsOf: url) else { continue }
            bytes += data.count
            text += String(decoding: data, as: UTF8.self)
        }
        text = NativeKitCrashLog.redact(text)
        if text.count > NativeKitCrashLog.maxBytes {
            text = String(text.suffix(NativeKitCrashLog.maxBytes))
        }
        call.resolve(["exists": bytes > 0, "text": text, "bytes": bytes])
    }

    @objc func clearCrashLog(_ call: CAPPluginCall) {
        for name in ["nk_crash.log.1", "nk_crash.log"] {
            if let url = NativeKitCrashLog.fileURL(name) {
                try? FileManager.default.removeItem(at: url)
            }
        }
        call.resolve()
    }

    @objc func startBackgroundLocation(_ call: CAPPluginCall) {
        let manager = locationManager ?? CLLocationManager()
        locationManager = manager
        manager.delegate = self
        let status = manager.authorizationStatus
        if status == .notDetermined { manager.requestAlwaysAuthorization(); call.reject("Location authorization requested; approve it and retry"); return }
        if status == .authorizedWhenInUse { manager.requestAlwaysAuthorization(); call.reject("Choose Always Allow, then retry background location"); return }
        guard status == .authorizedAlways else { call.reject("Always location permission is required"); return }
        manager.desiredAccuracy = (call.getString("desiredAccuracy") ?? "high") == "high" ? kCLLocationAccuracyBest : kCLLocationAccuracyHundredMeters
        manager.distanceFilter = call.getDouble("minDistanceM") ?? 10
        manager.pausesLocationUpdatesAutomatically = true
        manager.allowsBackgroundLocationUpdates = true
        manager.showsBackgroundLocationIndicator = true
        maxLocationBuffer = max(10, min(1000, call.getInt("maxBuffer") ?? 100))
        manager.startUpdatingLocation()
        UserDefaults.standard.set(true, forKey: "nativekit.location.running")
        call.resolve(["running": true])
    }

    @objc func stopBackgroundLocation(_ call: CAPPluginCall) {
        locationManager?.stopUpdatingLocation()
        locationManager?.allowsBackgroundLocationUpdates = false
        UserDefaults.standard.set(false, forKey: "nativekit.location.running")
        call.resolve()
    }

    @objc func getBackgroundLocationStatus(_ call: CAPPluginCall) {
        let status = locationManager?.authorizationStatus ?? CLLocationManager().authorizationStatus
        let permission: String
        switch status { case .authorizedAlways: permission = "granted"; case .authorizedWhenInUse: permission = "foreground-only"; case .notDetermined: permission = "prompt"; default: permission = "denied" }
        call.resolve(["running": UserDefaults.standard.bool(forKey: "nativekit.location.running"), "permission": permission, "platform": "ios"])
    }

    @objc func getBufferedLocations(_ call: CAPPluginCall) {
        call.resolve(["locations": UserDefaults.standard.array(forKey: locationDefaultsKey) ?? []])
    }

    @objc func clearBufferedLocations(_ call: CAPPluginCall) {
        UserDefaults.standard.removeObject(forKey: locationDefaultsKey); call.resolve()
    }

    public func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        for location in locations {
            var value: [String: Any] = [
                "latitude": location.coordinate.latitude,
                "longitude": location.coordinate.longitude,
                "accuracy": location.horizontalAccuracy,
                "timestamp": location.timestamp.timeIntervalSince1970 * 1000,
            ]
            if location.verticalAccuracy >= 0 { value["altitude"] = location.altitude }
            if location.speed >= 0 { value["speed"] = location.speed }
            if location.course >= 0 { value["bearing"] = location.course }
            var buffered = UserDefaults.standard.array(forKey: locationDefaultsKey) as? [[String: Any]] ?? []
            buffered.append(value)
            if buffered.count > maxLocationBuffer { buffered.removeFirst(buffered.count - maxLocationBuffer) }
            UserDefaults.standard.set(buffered, forKey: locationDefaultsKey)
            notifyListeners("nativeLocation", data: value, retainUntilConsumed: true)
        }
    }

    public func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        notifyListeners("nativeLocationError", data: ["message": error.localizedDescription], retainUntilConsumed: true)
    }

    @objc func openAppSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString), UIApplication.shared.canOpenURL(url) else { call.reject("Unable to open app settings"); return }
            UIApplication.shared.open(url) { opened in opened ? call.resolve() : call.reject("Unable to open app settings") }
        }
    }

    /// Opens a URL with the system's choice of app (normally the browser).
    /// window.open() is not reliable inside a Capacitor WKWebView, so the
    /// open_url device tool routes through here where failures reject and
    /// can be reported honestly. The JS caller validated the https: scheme.
    @objc func openUrl(_ call: CAPPluginCall) {
        // F16 parity with Android: https, plus the user-action schemes
        // tel:/mailto:/sms:. Everything else (file:, content:, custom app
        // schemes) is refused natively on both platforms.
        guard let urlString = call.getString("url"), urlString.count <= 8192,
              let url = URL(string: urlString),
              ["https", "tel", "mailto", "sms"].contains(url.scheme?.lowercased() ?? ""),
              url.scheme?.lowercased() != "https" || !(url.host ?? "").isEmpty else {
            call.reject("Only https:, tel:, mailto: and sms: URLs can be opened")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url) { opened in
                opened ? call.resolve() : call.reject("No app on this device could open that URL")
            }
        }
    }

    // MARK: - Voice language packs (TinyASR)
    private var voicePacks: VoicePackManager { VoicePackManager() }

    @objc func voicePacksList(_ call: CAPPluginCall) {
        call.resolve(voicePacks.list())
    }

    @objc func voicePackDownload(_ call: CAPPluginCall) {
        let packId = call.getString("packId") ?? ""
        voicePacks.download(packId: packId, progress: { [weak self] done, total in
            self?.notifyListeners("voicePackProgress", data: [
                "packId": packId, "doneBytes": done, "totalBytes": total,
                "progress": total > 0 ? Double(done) / Double(total) : 0,
            ])
        }, completion: { result in
            switch result {
            case .success: call.resolve(["packId": packId, "installed": true])
            case .failure(let error): call.reject(error.localizedDescription)
            }
        })
    }

    @objc func voicePackRemove(_ call: CAPPluginCall) {
        let packId = call.getString("packId") ?? ""
        VoiceEngineSession.unloadIfLoaded(packId: packId)
        call.resolve(["packId": packId, "removed": voicePacks.remove(packId: packId)])
    }

    private var voiceSession: VoiceEngineSession?
    private var voiceSessionId: String?

    @objc func voiceSessionStart(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        let packId = call.getString("packId") ?? ""
        let language = call.getString("language") ?? ""
        guard !id.isEmpty, !packId.isEmpty, !language.isEmpty else {
            call.reject("id, packId and language are required")
            return
        }
        let session = VoiceEngineSession(packs: voicePacks, packId: packId, language: language) { [weak self] event in
            guard let self else { return }
            var data: [String: Any] = ["id": id, "type": event.type]
            if let text = event.text { data["text"] = text }
            if let code = event.code { data["code"] = code }
            if let error = event.error { data["error"] = error }
            if event.type == "end", self.voiceSessionId == id {
                self.voiceSession = nil
                self.voiceSessionId = nil
            }
            self.notifyListeners("voiceSession", data: data)
        }
        // Claim the reference only after start succeeds, else a BUSY
        // rejection orphans the running session and stop no-ops.
        if !session.start() {
            call.reject("Another voice session is already running", "BUSY")
            return
        }
        voiceSession = session
        voiceSessionId = id
        call.resolve()
    }

    @objc func voiceSessionStop(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        if id.isEmpty || id == voiceSessionId { voiceSession?.stop() }
        call.resolve()
    }

    @objc func voiceSessionAbort(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        if id.isEmpty || id == voiceSessionId { voiceSession?.abort() }
        call.resolve()
    }
    deinit {
        for (_, handle) in streams { handle.session.invalidateAndCancel() }
        locationManager?.stopUpdatingLocation()
    }
}

/// Internal, capped, redacted crash log — the iOS counterpart of Android
/// MainActivity.installCrashLogger (audit F11). Writes only inside the app
/// sandbox (Application Support), rotates at 256 KB, redacts URLs, paths
/// and secret-looking values before writing, and chains to the previous
/// handler so normal crash reporting still runs. Export is user-initiated
/// via getCrashLog; nothing leaves the device from here.
enum NativeKitCrashLog {
    static let maxBytes = 256 * 1024
    private static var previous: (@convention(c) (NSException) -> Void)?

    static func fileURL(_ name: String) -> URL? {
        FileManager.default
            .urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first?
            .appendingPathComponent(name)
    }

    static func install() {
        previous = NSGetUncaughtExceptionHandler()
        NSSetUncaughtExceptionHandler { exception in
            NativeKitCrashLog.append(exception)
            NativeKitCrashLog.previous?(exception)
        }
    }

    static func redact(_ text: String) -> String {
        var out = text
        let rules: [(String, String)] = [
            (#"https?://\S+"#, "<url>"),
            (#"(/private)?/var/\S+"#, "<path>"),
            (#"/Users/\S+"#, "<path>"),
            (#"(?i)(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+"#, "$1=<redacted>"),
        ]
        for (pattern, replacement) in rules {
            if let regex = try? NSRegularExpression(pattern: pattern) {
                out = regex.stringByReplacingMatches(
                    in: out,
                    range: NSRange(out.startIndex..., in: out),
                    withTemplate: replacement
                )
            }
        }
        return out
    }

    private static func append(_ exception: NSException) {
        guard let url = fileURL("nk_crash.log") else { return }
        let entry = redact(
            "=== NativeKit crash \(Date()) ===\n"
                + "\(exception.name.rawValue): \(exception.reason ?? "")\n"
                + exception.callStackSymbols.joined(separator: "\n")
                + "\n\n"
        )
        let fm = FileManager.default
        try? fm.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        if let size = (try? fm.attributesOfItem(atPath: url.path)[.size] as? Int) ?? nil,
           size > maxBytes, let rotated = fileURL("nk_crash.log.1") {
            try? fm.removeItem(at: rotated)
            try? fm.moveItem(at: url, to: rotated)
        }
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(Data(entry.utf8))
            try? handle.close()
        } else {
            try? Data(entry.utf8).write(to: url)
        }
    }
}
