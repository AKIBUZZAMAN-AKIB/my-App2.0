import Foundation
import Capacitor
import UIKit
import WebKit

@objc(NativeKitIsolatedBrowserPlugin)
public final class NativeKitIsolatedBrowserPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeKitIsolatedBrowserPlugin"
    public let jsName = "NativeKitIsolatedBrowser"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "runtimeInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isStaged", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "beginStage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeStageChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "commitStage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "abortStage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeStagedApp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "closeUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dismissPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "postMessage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "panelResponse", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearSiteData", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "policyRegister", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "policyGet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "policySetDecision", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "policySetEnabled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "policyAddShareGrant", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "policyRemoveShareGrant", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authorizeCall", returnType: CAPPluginReturnPromise)
    ]

    private var controllers: [String: IsolatedBrowserViewController] = [:]
    private var remoteControllers: [String: RemoteBrowserViewController] = [:]
    private var promptQueues: [String: [() -> Void]] = [:]
    private var promptBusy: Set<String> = []

    private final class PendingPermission {
        let sessionId: String
        let call: CAPPluginCall
        var alert: UIAlertController?
        var timeout: DispatchWorkItem?
        init(sessionId: String, call: CAPPluginCall) {
            self.sessionId = sessionId
            self.call = call
        }
    }
    private var pendingPermissions: [String: PendingPermission] = [:]
    private var pendingPanel: [String: (sessionId: String, completion: ([String: Any]?, String?) -> Void)] = [:]
    private static let panelActions: Set<String> = ["snapshot", "setCapability", "setMethod", "setNetworkMode", "setAllowedHosts", "setBlockedHosts", "revokeToolGrant", "clearData", "clearActivity", "close"]

    @objc func runtimeInfo(_ call: CAPPluginCall) {
        call.resolve([
            "supported": true,
            "platform": "ios",
            "persistentPartitions": ProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 17,
            // One mini app on screen at a time on iOS (no process slots; WebKit gives each
            // WKWebView its own content process). The host bridge reads this to decide
            // whether a message may open a second app next to the sender.
            "maxConcurrentSessions": 1
        ])
    }

    @objc func isStaged(_ call: CAPPluginCall) {
        do { call.resolve(["staged": try IsolatedAppStore.isStaged(appId: required(call, "appId"), integrity: required(call, "integrity"))]) }
        catch { reject(call, error) }
    }

    @objc func beginStage(_ call: CAPPluginCall) {
        do {
            let stageId = try IsolatedAppStore.begin(
                appId: required(call, "appId"),
                integrity: required(call, "integrity"),
                entry: required(call, "entry"),
                fileCount: requiredInt(call, "fileCount"),
                totalBytes: Int64(requiredInt(call, "totalBytes"))
            )
            call.resolve(["stageId": stageId])
        } catch { reject(call, error) }
    }

    @objc func writeStageChunk(_ call: CAPPluginCall) {
        do {
            let written = try IsolatedAppStore.writeChunk(
                stageId: required(call, "stageId"),
                path: required(call, "path"),
                offset: Int64(requiredInt(call, "offset")),
                encoded: call.getString("data") ?? "",
                final: call.getBool("final") ?? false
            )
            call.resolve(["bytesWritten": written])
        } catch { reject(call, error) }
    }

    @objc func commitStage(_ call: CAPPluginCall) {
        do { call.resolve(["origin": "nativekit-app://\(try IsolatedAppStore.commit(stageId: required(call, "stageId")))"]) }
        catch { reject(call, error) }
    }

    @objc func abortStage(_ call: CAPPluginCall) {
        do { try IsolatedAppStore.abort(stageId: required(call, "stageId")); call.resolve() }
        catch { reject(call, error) }
    }

    @objc func removeStagedApp(_ call: CAPPluginCall) {
        do {
            let appId = try required(call, "appId")
            try IsolatedAppStore.remove(appId: appId)
            MiniAppPolicyStore.remove(appId)
            if #available(iOS 17.0, *) {
                let identifier = IsolatedAppStore.profileIdentifier(appId)
                Task {
                    do { try await WKWebsiteDataStore.remove(forIdentifier: identifier); call.resolve() }
                    catch { self.reject(call, error) }
                }
            } else { call.resolve() }
        } catch { reject(call, error) }
    }

    @objc func open(_ call: CAPPluginCall) {
        do {
            let sessionId = try required(call, "sessionId")
            guard controllers[sessionId] == nil, controllers.isEmpty, remoteControllers.isEmpty else { throw pluginError("Another isolated browser session is already open") }
            let appId = try required(call, "appId")
            let integrity = try required(call, "integrity")
            let token = try required(call, "token")
            let sessionTitle = try required(call, "title")
            guard try IsolatedAppStore.isStaged(appId: appId, integrity: integrity) else { throw pluginError("App package is not staged") }
            let root = try IsolatedAppStore.committedDirectory(appId: appId, integrity: integrity)
            let controller = IsolatedBrowserViewController(
                sessionId: sessionId,
                appId: appId,
                token: token,
                title: try required(call, "title"),
                packageRoot: root,
                entry: try required(call, "entry"),
                bootstrap: try required(call, "bootstrap"),
                allowedHosts: try validatedAllowedHosts(call.getArray("allowedHosts", String.self) ?? []),
                blockedHosts: try validatedAllowedHosts(call.getArray("blockedHosts", String.self) ?? []),
                allowDirectNetwork: call.getBool("allowDirectNetwork") ?? false,
                networkMode: call.getString("networkMode") ?? "",
                mediaAutoplay: call.getBool("mediaAutoplay") ?? false,
                hangTerminationDelayMs: try requiredInt(call, "hangTerminationDelayMs")
            )
            controller.onRequest = { [weak self] request, origin in
                // Native policy enforcement point: decided here, before host JS sees the call.
                self?.gateRequest(sessionId: sessionId, appId: appId, token: token, origin: origin, request: request, title: sessionTitle)
            }
            controller.onStatus = { [weak self] state, reason in
                self?.notifyListeners("isolatedBrowserStatus", data: [
                    "sessionId": sessionId,
                    "appId": appId,
                    "state": state,
                    "reason": reason
                ], retainUntilConsumed: true)
            }
            controller.onPanelRequest = { [weak self] action, payload, completion in
                guard let self, Self.panelActions.contains(action),
                      let data = try? JSONSerialization.data(withJSONObject: payload), let json = String(data: data, encoding: .utf8) else { completion(nil, "Invalid control panel request"); return }
                if action == "setCapability" || action == "setMethod" {
                    // The tap happened in the host-drawn trusted panel: the native store applies it.
                    do {
                        let decision = payload["decision"] as? String ?? ""
                        if action == "setCapability" {
                            _ = try MiniAppPolicyStore.applyDecision(appId: appId, capability: payload["capability"] as? String ?? "", method: nil, decision: decision)
                        } else {
                            _ = try MiniAppPolicyStore.applyDecision(appId: appId, capability: nil, method: payload["method"] as? String ?? "", decision: decision)
                        }
                    } catch {
                        completion(nil, error.localizedDescription)
                        return
                    }
                }
                let requestId = UUID().uuidString
                self.pendingPanel[requestId] = (sessionId, completion)
                self.notifyListeners("isolatedBrowserPanelRequest", data: ["sessionId": sessionId, "appId": appId, "requestId": requestId, "action": action, "payload": json, "source": "host"])
                DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
                    if let pending = self?.pendingPanel.removeValue(forKey: requestId) { pending.completion(nil, "The host app did not respond. Try again.") }
                }
            }
            controller.onClose = { [weak self] in
                self?.pendingPanel = self?.pendingPanel.filter { $0.value.sessionId != sessionId } ?? [:]
                self?.cancelPermissionRequests(sessionId: sessionId, reason: "The isolated app session was closed")
                self?.controllers.removeValue(forKey: sessionId)
            }
            controllers[sessionId] = controller
            DispatchQueue.main.async {
                guard let presenter = self.bridge?.viewController else {
                    self.controllers.removeValue(forKey: sessionId)
                    call.reject("Capacitor view controller is unavailable")
                    return
                }
                if call.getBool("hidden") == true {
                    // Headless tool run (bridge/mini-app-tools.ts): the page runs in an invisible,
                    // non-interactive child view; close() removes it again.
                    controller.runsHidden = true
                    presenter.addChild(controller)
                    controller.view.frame = presenter.view.bounds
                    controller.view.alpha = 0
                    controller.view.isUserInteractionEnabled = false
                    controller.view.accessibilityElementsHidden = true
                    presenter.view.insertSubview(controller.view, at: 0)
                    controller.didMove(toParent: presenter)
                    call.resolve(["origin": "nativekit-app://\(controller.originHost)"])
                    return
                }
                let navigation = UINavigationController(rootViewController: controller)
                navigation.modalPresentationStyle = .fullScreen
                presenter.present(navigation, animated: true) {
                    call.resolve(["origin": "nativekit-app://\(controller.originHost)"])
                }
            }
        } catch { reject(call, error) }
    }

    @objc func openUrl(_ call: CAPPluginCall) {
        do {
            let sessionId = try required(call, "sessionId")
            guard controllers.isEmpty, remoteControllers.isEmpty else { throw pluginError("Another isolated browser session is already open") }
            let rawURL = try required(call, "url")
            guard let url = URL(string: rawURL), url.scheme?.lowercased() == "https", url.host != nil, url.user == nil, url.password == nil else {
                throw pluginError("Remote URL mode accepts HTTPS URLs without embedded credentials only")
            }
            let title = call.getString("title") ?? url.host ?? "Browser"
            let allowedHosts = try validatedAllowedHosts(call.getArray("allowedHosts", String.self) ?? [])
            let controller = try RemoteBrowserViewController(sessionId: sessionId, title: title, url: url, allowedHosts: allowedHosts)
            controller.onStatus = { [weak self] state, reason in
                self?.notifyListeners("remoteBrowserStatus", data: ["sessionId": sessionId, "state": state, "reason": reason], retainUntilConsumed: true)
            }
            controller.onClose = { [weak self] in self?.remoteControllers.removeValue(forKey: sessionId) }
            remoteControllers[sessionId] = controller
            DispatchQueue.main.async {
                guard let presenter = self.bridge?.viewController else {
                    self.remoteControllers.removeValue(forKey: sessionId)
                    call.reject("Capacitor view controller is unavailable")
                    return
                }
                let navigation = UINavigationController(rootViewController: controller)
                navigation.modalPresentationStyle = .fullScreen
                presenter.present(navigation, animated: true) { call.resolve(["sessionId": sessionId]) }
            }
        } catch { reject(call, error) }
    }

    @objc func closeUrl(_ call: CAPPluginCall) {
        let sessionId = call.getString("sessionId") ?? ""
        guard let controller = remoteControllers[sessionId] else { call.resolve(); return }
        DispatchQueue.main.async { [weak self] in
            controller.close {
                if self?.remoteControllers[sessionId] === controller { self?.remoteControllers.removeValue(forKey: sessionId) }
                call.resolve()
            }
        }
    }

    @objc func requestPermission(_ call: CAPPluginCall) {
        do {
            let sessionId = try required(call, "sessionId")
            let requestId = try required(call, "requestId")
            let appName = try required(call, "appName")
            let capability = try required(call, "capability")
            let method = try required(call, "method")
            let summary = call.getString("argumentSummary") ?? ""
            let timeoutMs = max(1_000, min(120_000, try requiredInt(call, "timeoutMs")))
            guard requestId.count <= 100, appName.count <= 120, capability.count <= 80, method.count <= 200, summary.count <= 1_500 else {
                throw pluginError("Permission request metadata is too large")
            }
            DispatchQueue.main.async {
                guard self.pendingPermissions[requestId] == nil else { call.reject("Permission request ID is already active"); return }
                guard let controller = self.controllers[sessionId], controller.viewIfLoaded?.window != nil else {
                    call.reject("Trusted permission UI is unavailable for this isolated session")
                    return
                }
                let pending = PendingPermission(sessionId: sessionId, call: call)
                self.pendingPermissions[requestId] = pending
                let alert = UIAlertController(
                    title: "\(appName) requests native access",
                    message: "Capability: \(capability)\nMethod: \(method)\(summary.isEmpty ? "" : "\nArguments: \(summary)")\n\nOnly approve if you trust this installed app and expect this action.",
                    preferredStyle: .alert
                )
                pending.alert = alert
                for (title, action, style) in [
                    ("Allow once", "allow_once", UIAlertAction.Style.default),
                    ("Always allow this method", "allow_always", UIAlertAction.Style.default),
                    ("Block once", "block_once", UIAlertAction.Style.cancel),
                    ("Always block this method", "block_always", UIAlertAction.Style.destructive)
                ] {
                    alert.addAction(UIAlertAction(title: title, style: style) { [weak self] _ in
                        self?.finishPermissionRequest(requestId: requestId, action: action, error: nil)
                    })
                }
                let timeout = DispatchWorkItem { [weak self] in
                    self?.finishPermissionRequest(requestId: requestId, action: nil, error: "Trusted permission prompt timed out")
                }
                pending.timeout = timeout
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(timeoutMs), execute: timeout)
                controller.present(alert, animated: true)
            }
        } catch { reject(call, error) }
    }

    private func finishPermissionRequest(requestId: String, action: String?, error: String?) {
        guard let pending = pendingPermissions.removeValue(forKey: requestId) else { return }
        pending.timeout?.cancel()
        if pending.alert?.presentingViewController != nil { pending.alert?.dismiss(animated: true) }
        if let error { pending.call.reject(error) }
        else { pending.call.resolve(["shown": true, "action": action ?? "block_once"]) }
    }

    private func cancelPermissionRequests(sessionId: String, reason: String) {
        let requestIds = pendingPermissions.compactMap { requestId, pending in pending.sessionId == sessionId ? requestId : nil }
        for requestId in requestIds { finishPermissionRequest(requestId: requestId, action: nil, error: reason) }
    }

    @objc func dismissPermission(_ call: CAPPluginCall) {
        do {
            let sessionId = try required(call, "sessionId")
            let requestId = try required(call, "requestId")
            DispatchQueue.main.async {
                if self.pendingPermissions[requestId]?.sessionId == sessionId {
                    self.finishPermissionRequest(requestId: requestId, action: nil, error: "Permission request was resolved by the trusted host")
                }
                call.resolve()
            }
        } catch { reject(call, error) }
    }

    @objc func postMessage(_ call: CAPPluginCall) {
        do {
            let sessionId = try required(call, "sessionId")
            guard let controller = controllers[sessionId] else { throw pluginError("Isolated renderer response channel is unavailable") }
            let message = try required(call, "message")
            DispatchQueue.main.async {
                controller.postMessage(message) { error in
                    if let error { call.reject(error.localizedDescription, nil, error) }
                    else { call.resolve() }
                }
            }
        } catch { reject(call, error) }
    }

    @objc func panelResponse(_ call: CAPPluginCall) {
        let sessionId = call.getString("sessionId") ?? ""
        let requestId = call.getString("requestId") ?? ""
        let resultJson = call.getString("result") ?? ""
        let error = call.getString("error") ?? ""
        DispatchQueue.main.async { [weak self] in
            guard let pending = self?.pendingPanel[requestId], pending.sessionId == sessionId else { call.reject("Isolated control panel channel is unavailable"); return }
            self?.pendingPanel.removeValue(forKey: requestId)
            if !error.isEmpty { pending.completion(nil, error) }
            else {
                let object = (resultJson.data(using: .utf8)).flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
                pending.completion(object ?? [:], object == nil ? "The host returned an invalid response" : nil)
            }
            call.resolve()
        }
    }

    @objc func clearSiteData(_ call: CAPPluginCall) {
        do {
            let appId = try required(call, "appId")
            guard controllers.isEmpty else { throw pluginError("Close the isolated app before clearing its site data") }
            if #available(iOS 17.0, *) {
                let identifier = IsolatedAppStore.profileIdentifier(appId)
                Task {
                    do { try await WKWebsiteDataStore.remove(forIdentifier: identifier); call.resolve() }
                    catch { self.reject(call, error) }
                }
            } else { call.resolve() }
        } catch { reject(call, error) }
    }

    @objc func close(_ call: CAPPluginCall) {
        let sessionId = call.getString("sessionId") ?? ""
        cancelPermissionRequests(sessionId: sessionId, reason: "The isolated app session was closed")
        guard let controller = controllers[sessionId] else { call.resolve(); return }
        DispatchQueue.main.async { [weak self] in
            controller.close {
                if self?.controllers[sessionId] === controller { self?.controllers.removeValue(forKey: sessionId) }
                call.resolve()
            }
        }
    }

    private func validatedAllowedHosts(_ values: [String]) throws -> [String] {
        var result: [String] = []
        var seen = Set<String>()
        for raw in values {
            let value = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !value.isEmpty, value.count <= 260 else { throw pluginError("Invalid allowed host") }
            let hostAndPort = value.split(separator: ":", omittingEmptySubsequences: false)
            guard hostAndPort.count == 1 || hostAndPort.count == 2 else { throw pluginError("Invalid allowed host") }
            if hostAndPort.count == 2 {
                guard let port = Int(hostAndPort[1]), port >= 1, port <= 65_535 else { throw pluginError("Invalid allowed host port") }
            }
            var hostname = String(hostAndPort[0])
            if hostname.hasPrefix("*.") { hostname.removeFirst(2) }
            let labels = hostname.split(separator: ".", omittingEmptySubsequences: false)
            guard !labels.isEmpty, hostname.count <= 253 else { throw pluginError("Invalid allowed host") }
            for label in labels {
                let scalars = Array(label.unicodeScalars)
                let asciiAlphanumeric: (Unicode.Scalar) -> Bool = { scalar in
                    (scalar.value >= 48 && scalar.value <= 57) || (scalar.value >= 97 && scalar.value <= 122)
                }
                guard !scalars.isEmpty, scalars.count <= 63,
                      asciiAlphanumeric(scalars[0]), asciiAlphanumeric(scalars[scalars.count - 1]),
                      scalars.allSatisfy({ asciiAlphanumeric($0) || $0.value == 45 }) else {
                    throw pluginError("Invalid allowed host")
                }
            }
            if seen.insert(value).inserted { result.append(value) }
        }
        return result
    }

    private func required(_ call: CAPPluginCall, _ key: String) throws -> String {
        guard let value = call.getString(key), !value.isEmpty else { throw pluginError("Missing \(key)") }
        return value
    }

    private func requiredInt(_ call: CAPPluginCall, _ key: String) throws -> Int {
        guard let value = call.getInt(key) else { throw pluginError("Missing \(key)") }
        return value
    }

    private func reject(_ call: CAPPluginCall, _ error: Error) {
        call.reject(error.localizedDescription, nil, error)
    }

    // MARK: - Native policy enforcement point

    private struct GateResult {
        let allowed: (String) -> Void
        let denied: (String, String) -> Void
    }

    private final class OnceFlag { var done = false }

    private static let nativePromptTimeoutSeconds = 90
    private static let maxQueuedPrompts = 16
    private static let consentActions: [(String, String, UIAlertAction.Style)] = [
        ("Allow once", "allow_once", .default),
        ("Always allow", "allow_always", .default),
        ("Block once", "block_once", .cancel),
        ("Always block", "block_always", .destructive)
    ]

    /// Every mini-app RPC is classified and decided here, from the native policy store,
    /// before host JavaScript sees it. Blocked calls are answered natively, "ask" calls go
    /// through a native alert whose answer is written straight into the native store, and
    /// only allowed calls are forwarded to the host bridge with the native authorization.
    private func gateRequest(sessionId: String, appId: String, token: String, origin: String, request: String, title: String) {
        let call = MiniAppPolicyGate.classify(request, appId: appId)
        switch call.kind {
        case .malformed:
            return
        case .control:
            forwardRequest(sessionId: sessionId, appId: appId, token: token, origin: origin, request: request, call: call, authorization: "control")
            return
        case .unknown:
            denyRequest(sessionId: sessionId, appId: appId, token: token, call: call, code: "POLICY_DENIED", message: "Native API is not exposed to App Browser: \(call.method)")
            return
        case .call:
            break
        }
        // Sandboxed means no internet: refuse network broker calls natively too (the host
        // bridge's checkAppUrl refuses them again), so no prompt is ever shown for them.
        if controllers[sessionId]?.isSandboxed == true && MiniAppPolicyGate.networkMethods.contains(call.policyMethod) {
            denyRequest(sessionId: sessionId, appId: appId, token: token, call: call, code: "NETWORK_SANDBOXED", message: "This app is sandboxed (no internet access)")
            return
        }
        decideNatively(
            queueKey: sessionId, appId: appId, title: title, capability: call.capability, policyMethod: call.policyMethod, summary: call.summary,
            presenter: { [weak self] in self?.controllers[sessionId] },
            alive: { [weak self] in self?.controllers[sessionId] != nil },
            result: GateResult(
                allowed: { [weak self] authorization in
                    guard let self = self, self.controllers[sessionId] != nil else { return }
                    self.forwardRequest(sessionId: sessionId, appId: appId, token: token, origin: origin, request: request, call: call, authorization: authorization)
                },
                denied: { [weak self] code, message in
                    self?.denyRequest(sessionId: sessionId, appId: appId, token: token, call: call, code: code, message: message)
                }
            )
        )
    }

    private func decideNatively(queueKey: String, appId: String, title: String, capability: String, policyMethod: String, summary: String,
                                presenter: @escaping () -> UIViewController?, alive: @escaping () -> Bool, result: GateResult) {
        let record = MiniAppPolicyStore.get(appId)
        let decision = MiniAppPolicyStore.decide(record, method: policyMethod, capability: capability)
        if decision == MiniAppPolicyStore.allow { result.allowed("stored_allow"); return }
        if decision == MiniAppPolicyStore.block {
            result.denied("POLICY_DENIED", record == nil ? "No native policy is registered for \(appId)" : "Native API blocked for \(appId): \(policyMethod)")
            return
        }
        var queue = promptQueues[queueKey] ?? []
        guard queue.count < Self.maxQueuedPrompts else { result.denied("RATE_LIMITED", "Too many permission requests are waiting"); return }
        queue.append { [weak self] in
            guard let self = self else { return }
            guard alive() else {
                self.promptDone(queueKey)
                result.denied("PERMISSION_CANCELLED", "The requesting app session is no longer active")
                return
            }
            // Re-read: an earlier prompt in the queue may have answered this method already.
            let now = MiniAppPolicyStore.decide(MiniAppPolicyStore.get(appId), method: policyMethod, capability: capability)
            if now != MiniAppPolicyStore.ask {
                self.promptDone(queueKey)
                if now == MiniAppPolicyStore.allow { result.allowed("stored_allow") }
                else { result.denied("POLICY_DENIED", "Native API blocked for \(appId): \(policyMethod)") }
                return
            }
            let detail = summary.isEmpty ? "" : "\nArguments: \(summary)"
            self.showNativeAlert(
                title: "\(title) requests native access",
                message: "Capability: \(capability)\nMethod: \(policyMethod)\(detail)\n\nOnly approve if you trust this installed app and expect this action.",
                actions: Self.consentActions,
                presenter: presenter
            ) { [weak self] action, reason in
                self?.onNativePromptSettled(queueKey: queueKey, appId: appId, capability: capability, policyMethod: policyMethod, action: action, reason: reason, alive: alive, result: result)
            }
        }
        promptQueues[queueKey] = queue
        pumpPrompts(queueKey)
    }

    private func onNativePromptSettled(queueKey: String, appId: String, capability: String, policyMethod: String, action: String?, reason: String?, alive: () -> Bool, result: GateResult) {
        defer { promptDone(queueKey) }
        guard let action = action else {
            let text = reason ?? "The permission prompt was dismissed"
            result.denied(text.lowercased().contains("timed out") ? "PERMISSION_TIMEOUT" : "PERMISSION_CANCELLED", text)
            return
        }
        do {
            // The user's answer goes straight into the native store; host JS never writes it.
            if action == "allow_always" {
                _ = try MiniAppPolicyStore.applyDecision(appId: appId, capability: nil, method: policyMethod, decision: MiniAppPolicyStore.allow)
            } else if action == "block_always" {
                _ = try MiniAppPolicyStore.applyDecision(appId: appId, capability: nil, method: policyMethod, decision: MiniAppPolicyStore.block)
            }
        } catch {
            result.denied("PERMISSION_UI_FAILED", "The native permission decision could not be saved: \(error.localizedDescription)")
            return
        }
        if action == "block_once" || action == "block_always" {
            result.denied(action == "block_always" ? "POLICY_BLOCKED_ALWAYS" : "POLICY_BLOCKED_ONCE", "Native API blocked by the host: \(policyMethod)")
            return
        }
        guard action == "allow_once" || action == "allow_always" else {
            result.denied("PERMISSION_CANCELLED", "Unknown permission answer")
            return
        }
        guard alive(), let current = MiniAppPolicyStore.get(appId), current["enabled"] as? Bool == true,
              MiniAppPolicyStore.effectiveIgnoringEnabled(current, method: policyMethod, capability: capability) != MiniAppPolicyStore.block else {
            result.denied("PERMISSION_CANCELLED", "Permission was revoked before the native operation started")
            return
        }
        result.allowed(action)
    }

    private func pumpPrompts(_ queueKey: String) {
        guard !promptBusy.contains(queueKey) else { return }
        guard var queue = promptQueues[queueKey], !queue.isEmpty else { promptQueues.removeValue(forKey: queueKey); return }
        promptBusy.insert(queueKey)
        let next = queue.removeFirst()
        promptQueues[queueKey] = queue
        next()
    }

    private func promptDone(_ queueKey: String) {
        guard promptBusy.remove(queueKey) != nil else { return }
        DispatchQueue.main.async { [weak self] in self?.pumpPrompts(queueKey) }
    }

    private func topPresenter(_ base: UIViewController?) -> UIViewController? {
        var top = base
        while let presented = top?.presentedViewController, !presented.isBeingDismissed { top = presented }
        return top
    }

    private func showNativeAlert(title: String, message: String, actions: [(String, String, UIAlertAction.Style)],
                                 presenter: () -> UIViewController?, completion: @escaping (String?, String?) -> Void) {
        guard let host = topPresenter(presenter()), host.viewIfLoaded?.window != nil else {
            completion(nil, "Trusted permission UI is unavailable")
            return
        }
        let once = OnceFlag()
        let finish: (String?, String?) -> Void = { action, reason in
            guard !once.done else { return }
            once.done = true
            completion(action, reason)
        }
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        for (label, action, style) in actions {
            alert.addAction(UIAlertAction(title: label, style: style) { _ in finish(action, nil) })
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(Self.nativePromptTimeoutSeconds)) { [weak alert] in
            guard !once.done else { return }
            if let alert = alert, alert.presentingViewController != nil { alert.dismiss(animated: true) }
            finish(nil, "Native API permission request timed out")
        }
        host.present(alert, animated: true)
    }

    private func forwardRequest(sessionId: String, appId: String, token: String, origin: String, request: String, call: MiniAppPolicyGate.Classified, authorization: String) {
        notifyListeners("isolatedBrowserRequest", data: [
            "sessionId": sessionId,
            "appId": appId,
            "token": token,
            "origin": origin,
            "request": request,
            "authorization": authorization,
            "policyCapability": call.capability,
            "policyMethod": call.policyMethod
        ], retainUntilConsumed: true)
    }

    private func denyRequest(sessionId: String, appId: String, token: String, call: MiniAppPolicyGate.Classified, code: String, message: String) {
        controllers[sessionId]?.postMessage(MiniAppPolicyGate.denial(token: token, id: call.id, code: code, message: message)) { _ in }
        notifyListeners("isolatedBrowserPolicyDecision", data: [
            "sessionId": sessionId,
            "appId": appId,
            "method": call.policyMethod,
            "capability": call.capability,
            "code": code,
            "message": message
        ])
    }

    // MARK: Native policy store API for host JS: read, register (never grants), lower, or
    // request a raise that only the user can confirm in a native alert.

    @objc func policyRegister(_ call: CAPPluginCall) {
        do {
            let appId = try required(call, "appId")
            let integrity = try required(call, "integrity")
            let requested = call.getArray("requestedCapabilities", String.self) ?? []
            let legacy = call.options?["legacy"] as? [String: Any]
            let declared = call.getArray("declaredKeys", String.self) ?? []
            let record = try MiniAppPolicyStore.register(appId: appId, integrity: integrity, requested: requested, declaredKeys: declared, legacy: legacy)
            call.resolve(["policy": MiniAppPolicyStore.publicView(record)])
        } catch { reject(call, error) }
    }

    @objc func policyGet(_ call: CAPPluginCall) {
        do {
            let appId = try required(call, "appId")
            if let record = MiniAppPolicyStore.get(appId) { call.resolve(["policy": MiniAppPolicyStore.publicView(record)]) }
            else { call.resolve(["policy": NSNull()]) }
        } catch { reject(call, error) }
    }

    @objc func policySetDecision(_ call: CAPPluginCall) {
        do {
            let appId = try required(call, "appId")
            let decision = try required(call, "decision")
            let capability = call.getString("capability")
            let method = call.getString("method")
            guard (capability == nil) != (method == nil) else { throw pluginError("Pass exactly one of capability or method") }
            guard let record = MiniAppPolicyStore.get(appId) else { throw pluginError("No native policy exists for this app") }
            if !MiniAppPolicyStore.isEscalation(record, capability: capability, method: method, decision: decision) {
                let updated = try MiniAppPolicyStore.applyDecision(appId: appId, capability: capability, method: method, decision: decision)
                call.resolve(["policy": MiniAppPolicyStore.publicView(updated)])
                return
            }
            let target = method ?? capability ?? ""
            let targetCapability = method.flatMap { MiniAppPolicyStore.capabilityForPolicyMethod($0) } ?? capability ?? ""
            confirmNatively(call: call, appId: appId, appName: call.getString("appName") ?? appId,
                            message: "Capability: \(targetCapability)\nTarget: \(target)\nChange this permission to: \(decision)?") {
                try MiniAppPolicyStore.applyDecision(appId: appId, capability: capability, method: method, decision: decision)
            }
        } catch { reject(call, error) }
    }

    /// Key-based shared storage: the reader redeemed an access key the owner generated. Host JS
    /// verified the key; the reader's sread:/swrite: grants are added only after the user
    /// confirms natively. Keys are built here from validated ids, never taken from host JS.
    @objc func policyAddShareGrant(_ call: CAPPluginCall) {
        do {
            let appId = try required(call, "appId")
            let owner = try required(call, "owner")
            let store = try required(call, "store")
            let access = try required(call, "access")
            let keys = try shareGrantKeys(appId: appId, owner: owner, store: store, access: access)
            let record = MiniAppPolicyStore.get(appId)
            guard record != nil else { throw pluginError("No native policy exists for this app") }
            if MiniAppPolicyStore.hasShareGrants(record, keys: keys) {
                call.resolve(["policy": MiniAppPolicyStore.publicView(record!)])
                return
            }
            let verb = access == "read" ? "read" : access == "write" ? "write to (but not read)" : "read and write"
            let ownerName = String((call.getString("ownerName") ?? owner).prefix(80))
            confirmNatively(call: call, appId: appId, appName: call.getString("appName") ?? appId,
                            message: "Capability: dataSharing\nTarget: \(owner) / \(store)\nLet this app \(verb) the \"\(store)\" storage shared by \(ownerName) (\(owner))? It used an access key from that app.") {
                try MiniAppPolicyStore.addShareGrants(appId: appId, keys: keys)
            }
        } catch { reject(call, error) }
    }

    /// Removes a reader's grants for one owner store (revoke / release). Lowering: no prompt.
    @objc func policyRemoveShareGrant(_ call: CAPPluginCall) {
        do {
            let appId = try required(call, "appId")
            let keys = try shareGrantKeys(appId: appId, owner: try required(call, "owner"), store: try required(call, "store"), access: call.getString("access") ?? "readwrite")
            if let record = try MiniAppPolicyStore.removeShareGrants(appId: appId, keys: keys) { call.resolve(["policy": MiniAppPolicyStore.publicView(record)]) }
            else { call.resolve(["policy": NSNull()]) }
        } catch { reject(call, error) }
    }

    private func shareGrantKeys(appId: String, owner: String, store: String, access: String) throws -> [String] {
        var keys: [String?] = []
        if access == "read" || access == "readwrite" { keys.append(MiniAppPolicyKeys.key(kind: "sread", appId: appId, first: owner, second: store)) }
        if access == "write" || access == "readwrite" { keys.append(MiniAppPolicyKeys.key(kind: "swrite", appId: appId, first: owner, second: store)) }
        let valid = keys.compactMap { $0 }
        guard !keys.isEmpty, valid.count == keys.count else { throw pluginError("Invalid share grant") }
        return valid
    }

    @objc func policySetEnabled(_ call: CAPPluginCall) {
        do {
            let appId = try required(call, "appId")
            let enabled = call.getBool("enabled") ?? false
            guard let record = MiniAppPolicyStore.get(appId) else { throw pluginError("No native policy exists for this app") }
            if !enabled || record["enabled"] as? Bool == true {
                let updated = try MiniAppPolicyStore.setEnabled(appId: appId, enabled: enabled)
                call.resolve(["policy": MiniAppPolicyStore.publicView(updated)])
                return
            }
            confirmNatively(call: call, appId: appId, appName: call.getString("appName") ?? appId,
                            message: "Turn this app back on? Its permissions stay as they are.") {
                try MiniAppPolicyStore.setEnabled(appId: appId, enabled: true)
            }
        } catch { reject(call, error) }
    }

    /// Iframe fallback (no isolated renderer): the same native decision, prompt included.
    @objc func authorizeCall(_ call: CAPPluginCall) {
        do {
            let appId = try required(call, "appId")
            let policyMethod = try required(call, "method")
            guard let capability = MiniAppPolicyStore.capabilityForPolicyMethod(policyMethod) else {
                call.reject("Native API is not exposed to App Browser: \(policyMethod)", "POLICY_DENIED")
                return
            }
            let summary = String((call.getString("argumentSummary") ?? "").prefix(300))
            let appName = call.getString("appName") ?? appId
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                self.decideNatively(
                    queueKey: "iframe:\(appId)", appId: appId, title: appName, capability: capability, policyMethod: policyMethod, summary: summary,
                    presenter: { [weak self] in self?.bridge?.viewController },
                    alive: { true },
                    result: GateResult(
                        allowed: { authorization in call.resolve(["authorization": authorization, "capability": capability]) },
                        denied: { code, message in call.reject(message, code) }
                    )
                )
            }
        } catch { reject(call, error) }
    }

    private func confirmNatively(call: CAPPluginCall, appId: String, appName: String, message: String, change: @escaping () throws -> [String: Any]) {
        let queueKey = "policy:\(appId)"
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            var queue = self.promptQueues[queueKey] ?? []
            guard queue.count < Self.maxQueuedPrompts else { call.reject("Too many permission changes are waiting", "RATE_LIMITED"); return }
            queue.append { [weak self] in
                guard let self = self else { return }
                self.showNativeAlert(
                    title: "Change permissions for \(appName)?",
                    message: message,
                    actions: [("Allow", "allow_once", .default), ("Cancel", "block_once", .cancel)],
                    presenter: { [weak self] in self?.bridge?.viewController }
                ) { [weak self] action, reason in
                    defer { self?.promptDone(queueKey) }
                    guard action == "allow_once" else {
                        call.reject(reason ?? "The permission change was not confirmed", "POLICY_CHANGE_DECLINED")
                        return
                    }
                    do {
                        let updated = try change()
                        call.resolve(["policy": MiniAppPolicyStore.publicView(updated)])
                    }
                    catch { call.reject(error.localizedDescription, nil, error) }
                }
            }
            self.promptQueues[queueKey] = queue
            self.pumpPrompts(queueKey)
        }
    }

    private func pluginError(_ message: String) -> NSError {
        NSError(domain: "NativeKitIsolatedBrowser", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
