import Foundation
import Capacitor

@objc(NativeAgentPlugin)
public class NativeAgentPlugin: CAPPlugin, CAPBridgedPlugin {
    private static let configPathKey = "mobilecron:native-agent-config-path"
    public let identifier = "NativeAgentPlugin"
    public let jsName = "NativeAgent"
    public let pluginMethods: [CAPPluginMethod] = [
        // Diagnostics
        CAPPluginMethod(name: "checkAvailability", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getEngineFeatures", returnType: CAPPluginReturnPromise),
        // Lifecycle
        CAPPluginMethod(name: "initWorkspace", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "initialize", returnType: CAPPluginReturnPromise),
        // App-owned runtime configuration
        CAPPluginMethod(name: "getRuntimeConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRuntimeConfig", returnType: CAPPluginReturnPromise),
        // Agent
        CAPPluginMethod(name: "sendMessage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "followUp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "followUpWithAttachments", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "abort", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "steer", returnType: CAPPluginReturnPromise),
        // Approval gate
        CAPPluginMethod(name: "respondToApproval", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respondToApprovalWithArgs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respondToMcpTool", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respondToProviderRequest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respondToCronApproval", returnType: CAPPluginReturnPromise),
        // Auth
        CAPPluginMethod(name: "setAuthKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteAuth", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "refreshToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getAuthStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exchangeOAuthCode", returnType: CAPPluginReturnPromise),
        // Sessions
        CAPPluginMethod(name: "listSessions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "loadSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resumeSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "rewindSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "forkSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "countTokens", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listToolRules", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setToolRules", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "purgeAttachment", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "subagents", returnType: CAPPluginReturnPromise),
        // Cron / heartbeat
        CAPPluginMethod(name: "addCronJob", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateCronJob", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeCronJob", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listCronJobs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "runCronJob", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listCronRuns", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "handleWake", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getSchedulerConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSchedulerConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setHeartbeatConfig", returnType: CAPPluginReturnPromise),
        // Background wakes (BGTaskScheduler + surfaced messages)
        CAPPluginMethod(name: "scheduleBackgroundWakes", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelBackgroundWakes", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getWakeStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "loadSurfacedMessages", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearSurfacedMessages", returnType: CAPPluginReturnPromise),
        // Skills
        CAPPluginMethod(name: "addSkill", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateSkill", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeSkill", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listSkills", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startSkill", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "endSkill", returnType: CAPPluginReturnPromise),
        // Tool Permissions
        CAPPluginMethod(name: "seedToolPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setToolPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listToolPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetToolPermissions", returnType: CAPPluginReturnPromise),
        // MCP
        CAPPluginMethod(name: "startMcp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restartMcp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeMcpTools", returnType: CAPPluginReturnPromise),
        // Models
        CAPPluginMethod(name: "getModels", returnType: CAPPluginReturnPromise),
        // Tools
        CAPPluginMethod(name: "invokeTool", returnType: CAPPluginReturnPromise),
    ]

    // ── Diagnostics ─────────────────────────────────────────────────────────

    /// Never rejects: reports whether the native agent library is usable here, so
    /// UI code can hide agent features instead of failing at call time. Mirrors
    /// the Android implementation (see docs/AGENT-ENGINE-0.5.2-BACKPORT.bn.md).
    @objc func checkAvailability(_ call: CAPPluginCall) {
        var available = true
        var reason = ""

        #if targetEnvironment(simulator)
        #if arch(arm64)
        let abi = "arm64-simulator"
        #else
        // The pinned xcframework ships ios-arm64 and ios-arm64-simulator slices
        // only — Intel Mac simulators have no matching slice.
        let abi = "x86_64-simulator"
        available = false
        reason = "NativeAgentFFI.xcframework has no x86_64-simulator slice in this build"
        #endif
        #else
        let abi = "arm64"
        #endif

        call.resolve([
            "abi": abi,
            "is64Bit": true,
            "available": available,
            "reason": reason,
            "engineGeneration": "0.5.2-public",
        ])
    }

    /// Backing storage for `handle`, guarded by `handleLock`.
    ///
    /// The race this closes: `initialize()` assigns the handle from a
    /// `DispatchQueue.global(qos: .userInitiated)` block, while every other
    /// bridge method reads it from the main thread. Swift gives no memory
    /// ordering guarantee for an unsynchronised property, so a reader could
    /// observe a stale `nil` (or, worse, a torn reference) after a successful
    /// initialize. Both sides now go through the same lock.
    private var _handle: NativeAgentHandle?
    private let handleLock = NSLock()

    /// Serialises initialize()/initWorkspace() and remembers the paths the
    /// engine was started with: a second initialize with the SAME paths is a
    /// no-op only while a handle exists (WebView reload) — initWorkspace()
    /// alone records the paths without creating an engine, so initialize()
    /// must still create one. With DIFFERENT paths it is refused — JS must
    /// not relocate the DB/auth/workspace under a running engine or poison
    /// the persisted config path for the next cold start.
    private let initLock = NSLock()
    private var initializedPaths: [String]?

    private var handle: NativeAgentHandle? {
        get {
            handleLock.lock()
            defer { handleLock.unlock() }
            return _handle
        }
        set {
            handleLock.lock()
            defer { handleLock.unlock() }
            _handle = newValue
        }
    }

    // ── Helper ──────────────────────────────────────────────────────────────

    /// JS may only name paths inside the app's own agent directory, as
    /// `files://agent/...` under Library. Anything else — an absolute path,
    /// `..` escaping the container, a sibling directory, or a symlink
    /// pointing out — is refused here at the native boundary, not trusted
    /// to the caller. Standardisation + symlink resolution happen before
    /// the containment check, so spelling tricks do not slip past it.
    private func resolvePath(_ path: String) throws -> String {
        func refuse(_ message: String) -> NSError {
            NSError(domain: "NativeAgentPlugin", code: 2, userInfo: [NSLocalizedDescriptionKey: message])
        }
        guard path.hasPrefix("files://") else {
            throw refuse("NativeAgent paths must be files:// paths inside the app sandbox")
        }
        let relative = String(path.dropFirst("files://".count))
        guard !relative.isEmpty, !relative.contains("\\"), !relative.contains("\0") else {
            throw refuse("NativeAgent path is not a valid sandbox-relative path")
        }
        let base = FileManager.default
            .urls(for: .libraryDirectory, in: .userDomainMask)
            .first!
        let agentRoot = base.appendingPathComponent("agent", isDirectory: true)
            .standardizedFileURL.resolvingSymlinksInPath()
        let resolved = base.appendingPathComponent(relative)
            .standardizedFileURL.resolvingSymlinksInPath()
        guard resolved.path == agentRoot.path
                || resolved.path.hasPrefix(agentRoot.path + "/") else {
            throw refuse("NativeAgent path escapes the agent directory")
        }
        // Ensure parent directory exists
        try? FileManager.default.createDirectory(
            at: resolved.deletingLastPathComponent(),
            withIntermediateDirectories: true,
            attributes: nil
        )
        return resolved.path
    }

    /// Cross-path guard for initialize()/initWorkspace(), on already-resolved
    /// (standardised, inside agent/) paths. The workspace is agent-writable,
    /// so it must be a strict subdirectory of agent/ — workspace == agent/
    /// would put the auth store and database inside it — and neither the db
    /// nor the auth path may live inside the workspace. All three distinct.
    /// Every comparison is case-folded: APFS is case-insensitive, so
    /// workspace=agent/Workspace with auth=agent/workspace/auth.json would
    /// otherwise pass each check while naming the same directory.
    private func validateInitPaths(_ paths: [String]) throws {
        func refuse(_ message: String) -> NSError {
            NSError(domain: "NativeAgentPlugin", code: 2, userInfo: [NSLocalizedDescriptionKey: message])
        }
        let db = paths[0].lowercased()
        let workspace = paths[1].lowercased()
        let auth = paths[2].lowercased()
        guard Set([db, workspace, auth]).count == 3 else {
            throw refuse("NativeAgent db, workspace and auth paths must be different")
        }
        let base = FileManager.default
            .urls(for: .libraryDirectory, in: .userDomainMask)
            .first!
        let agentRoot = base.appendingPathComponent("agent", isDirectory: true)
            .standardizedFileURL.resolvingSymlinksInPath().path.lowercased()
        guard workspace != agentRoot else {
            throw refuse("NativeAgent workspace must be a subdirectory of the agent directory")
        }
        guard db != workspace, !db.hasPrefix(workspace + "/") else {
            throw refuse("NativeAgent db path must not be inside the workspace")
        }
        guard auth != workspace, !auth.hasPrefix(workspace + "/") else {
            throw refuse("NativeAgent auth path must not be inside the workspace")
        }
    }

    private func resolveConfigPath(workspacePath: String) -> String {
        URL(fileURLWithPath: workspacePath)
            .deletingLastPathComponent()
            .appendingPathComponent(".native-agent-config.json")
            .path
    }

    private func withHandle(_ call: CAPPluginCall, _ block: @escaping (NativeAgentHandle) -> Void) {
        guard let h = handle else {
            return call.reject("NativeAgent not initialized — call initialize() first")
        }
        // Use GCD instead of Task{} — Rust FFI calls use block_on() which blocks
        // the calling thread. Swift Task{} uses a cooperative thread pool that can
        // deadlock when threads are blocked. GCD's concurrent queue is safe for blocking.
        DispatchQueue.global(qos: .userInitiated).async {
            block(h)
        }
    }

    @objc func getEngineFeatures(_ call: CAPPluginCall) {
        withHandle(call) { h in
            call.resolve(Self.jsonObject(h.getEngineFeatures()) ?? ["engineVersion": "unknown", "features": []])
        }
    }

    // ── Lifecycle ────────────────────────────────────────────────────────────

    @objc func initWorkspace(_ call: CAPPluginCall) {
        guard let dbPath = call.getString("dbPath") else {
            return call.reject("dbPath is required")
        }
        guard let workspacePath = call.getString("workspacePath") else {
            return call.reject("workspacePath is required")
        }
        guard let authProfilesPath = call.getString("authProfilesPath") else {
            return call.reject("authProfilesPath is required")
        }

        DispatchQueue.global(qos: .userInitiated).async { [self] in
            self.initLock.lock()
            defer { self.initLock.unlock() }
            do {
                let paths = [try self.resolvePath(dbPath),
                             try self.resolvePath(workspacePath),
                             try self.resolvePath(authProfilesPath)]
                try self.validateInitPaths(paths)
                if let existing = self.initializedPaths, existing != paths {
                    call.reject("NativeAgent already initialized with different paths; refusing to relocate its files")
                    return
                }
                try callInitWorkspace(
                    config: InitConfig(
                        dbPath: paths[0],
                        workspacePath: paths[1],
                        authProfilesPath: paths[2]
                    )
                )
                self.hardenAtRest([paths[2], paths[0]])
                // Record only after success: from here on a later
                // initWorkspace/initialize with different paths is refused
                // instead of relocating the engine's files.
                self.initializedPaths = paths
                call.resolve()
            } catch {
                call.reject("initWorkspace failed: \(error.localizedDescription)")
            }
        }
    }

    /// Keep credentials out of iCloud backups, and pin the Data Protection class.
    ///
    /// `auth-profiles.json` holds API keys and OAuth refresh tokens, and the
    /// engine's SQLite file holds the whole conversation history. Neither was
    /// excluded from backup, so both were copied into the user's iCloud backup
    /// — the one place these secrets leave the device without the user ever
    /// choosing to send them anywhere.
    ///
    /// The protection class is deliberately `completeUntilFirstUserAuthentication`
    /// and NOT `complete`. `complete` makes a file unreadable whenever the
    /// device is locked, which would break exactly the feature this plugin
    /// exists for: background cron wakes fire while the phone is in a pocket,
    /// and they must be able to read the auth file and the database. The chosen
    /// class still keeps everything encrypted until the first unlock after a
    /// reboot, which is what protects a powered-off or freshly-seized device.
    ///
    /// Best effort by design: a failure here must never stop initialization,
    /// because being unable to set an attribute is not a reason to leave the
    /// user without a working agent.
    private func hardenAtRest(_ paths: [String]) {
        for path in paths {
            let url = URL(fileURLWithPath: path)
            // The file may not exist yet on a first run; create the directory so
            // the attribute can be applied to it, and apply the rest lazily.
            let directory = url.deletingLastPathComponent()
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

            for target in [url, directory] {
                var marked = target
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try? marked.setResourceValues(values)

                if FileManager.default.fileExists(atPath: target.path) {
                    try? FileManager.default.setAttributes(
                        [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                        ofItemAtPath: target.path
                    )
                }
            }
        }
    }

    @objc func initialize(_ call: CAPPluginCall) {
        guard let dbPath = call.getString("dbPath") else {
            return call.reject("dbPath is required")
        }
        guard let workspacePath = call.getString("workspacePath") else {
            return call.reject("workspacePath is required")
        }
        guard let authProfilesPath = call.getString("authProfilesPath") else {
            return call.reject("authProfilesPath is required")
        }

        DispatchQueue.global(qos: .userInitiated).async { [self] in
            self.initLock.lock()
            defer { self.initLock.unlock() }
            do {
                let paths = [try self.resolvePath(dbPath),
                             try self.resolvePath(workspacePath),
                             try self.resolvePath(authProfilesPath)]
                try self.validateInitPaths(paths)
                if let existing = self.initializedPaths {
                    // Different paths: refuse, so JS cannot relocate the
                    // DB/auth/workspace or poison the persisted config path
                    // under a live engine.
                    if existing != paths {
                        call.reject("NativeAgent already initialized with different paths; refusing to relocate its files")
                        return
                    }
                    // Same paths with a live handle: WebView reload
                    // re-initialising — keep the running engine. Same paths
                    // WITHOUT a handle means only initWorkspace() ran, which
                    // records the paths but creates no engine; fall through
                    // so the handle is actually created below.
                    if self.handle != nil {
                        call.resolve()
                        return
                    }
                }
                let resolvedDbPath = paths[0]
                let resolvedWorkspacePath = paths[1]
                let resolvedAuthPath = paths[2]
                let config = InitConfig(
                    dbPath: resolvedDbPath,
                    workspacePath: resolvedWorkspacePath,
                    authProfilesPath: resolvedAuthPath
                )
                let h = try NativeAgentHandle(config: config)
                try h.setEventCallback(callback: NativeAgentEventBridge(plugin: self))
                let notifier = NativeNotifierImpl()
                // Ask for notification permission at init, while the app is in
                // the foreground. Without this the first cron result reached a
                // notification centre that had never been authorised and was
                // dropped silently.
                notifier.requestAuthorizationIfNeeded()
                try h.setNotifier(notifier: notifier)
                if let memoryProvider = MemoryProviderImpl.makeIfAvailable() {
                    try h.setMemoryProvider(provider: memoryProvider)
                }
                try h.persistConfig()
                // Applied after the engine has created the files, so the
                // attributes land on real paths rather than being skipped.
                self.hardenAtRest([resolvedAuthPath, resolvedDbPath])
                self.handle = h
                self.initializedPaths = paths
                UserDefaults.standard.set(
                    self.resolveConfigPath(workspacePath: resolvedWorkspacePath),
                    forKey: Self.configPathKey
                )
                call.resolve()
            } catch {
                call.reject("Failed to initialize NativeAgent: \(error.localizedDescription)")
            }
        }
    }

    // ── App-owned runtime configuration ──────────────────────────────────────

    @objc func getRuntimeConfig(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let config = try AgentRuntimeConfigStore.get()
                let data = try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
                guard let configJson = String(data: data, encoding: .utf8) else {
                    throw NSError(domain: "NativeAgentRuntimeConfig", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not encode runtime config"])
                }
                call.resolve(["configJson": configJson])
            } catch {
                call.reject("getRuntimeConfig failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func setRuntimeConfig(_ call: CAPPluginCall) {
        guard let configJson = call.getString("configJson") else {
            return call.reject("configJson is required")
        }
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let config = try AgentRuntimeConfigStore.update(configJson: configJson)
                let data = try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
                guard let canonicalJson = String(data: data, encoding: .utf8) else {
                    throw NSError(domain: "NativeAgentRuntimeConfig", code: 3, userInfo: [NSLocalizedDescriptionKey: "Could not encode runtime config"])
                }
                call.resolve(["configJson": canonicalJson])
            } catch {
                call.reject("setRuntimeConfig failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Agent ────────────────────────────────────────────────────────────────

    @objc func sendMessage(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let prompt = call.getString("prompt") else {
                return call.reject("prompt is required")
            }
            guard let sessionKey = call.getString("sessionKey") else {
                return call.reject("sessionKey is required")
            }

            do {
                let params = SendMessageParams(
                    prompt: prompt,
                    sessionKey: sessionKey,
                    model: call.getString("model"),
                    provider: call.getString("provider"),
                    systemPrompt: call.getString("systemPrompt") ?? "",
                    maxTurns: call.getInt("maxTurns").map { UInt32($0) },
                    allowedToolsJson: call.getString("allowedToolsJson"),
                    priorMessagesJson: call.getString("priorMessagesJson"),
                    attachmentsJson: call.getString("attachmentsJson")
                )
                let runId = try h.sendMessage(params: params)
                call.resolve(["runId": runId])
            } catch {
                call.reject("sendMessage failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func followUp(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                try h.followUp(prompt: call.getString("prompt") ?? "")
                call.resolve()
            } catch {
                call.reject("followUp failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func followUpWithAttachments(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                try h.followUpWithAttachments(
                    prompt: call.getString("prompt") ?? "",
                    attachmentsJson: call.getString("attachmentsJson")
                )
                call.resolve()
            } catch {
                call.reject("followUpWithAttachments failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func abort(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                try h.abort()
                call.resolve()
            } catch {
                call.reject("abort failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func steer(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                try h.steer(text: call.getString("text") ?? "")
                call.resolve()
            } catch {
                call.reject("steer failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Approval gate ────────────────────────────────────────────────────────

    @objc func respondToApproval(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let toolCallId = call.getString("toolCallId") else {
                return call.reject("toolCallId is required")
            }
            do {
                // Report whether a waiter actually received the answer,
                // like respondToApprovalWithArgs: the UI branches on
                // delivered=false. The no-requestId path goes through
                // the WithArgs FFI with nil args — same oldest-waiter
                // resolution, and it returns the flag.
                let delivered: Bool
                if let requestId = call.getString("requestId"), !requestId.isEmpty {
                    delivered = try h.respondToApprovalRequest(
                        requestId: requestId,
                        toolCallId: toolCallId,
                        approved: call.getBool("approved") ?? true,
                        reason: call.getString("reason"),
                        modifiedArgsJson: nil
                    )
                } else {
                    delivered = try h.respondToApprovalWithArgs(
                        toolCallId: toolCallId,
                        approved: call.getBool("approved") ?? true,
                        reason: call.getString("reason"),
                        modifiedArgsJson: nil
                    )
                }
                call.resolve(["delivered": delivered])
            } catch {
                call.reject("respondToApproval failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func respondToApprovalWithArgs(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let toolCallId = call.getString("toolCallId") else {
                return call.reject("toolCallId is required")
            }
            do {
                let delivered: Bool
                if let requestId = call.getString("requestId"), !requestId.isEmpty {
                    delivered = try h.respondToApprovalRequest(
                        requestId: requestId,
                        toolCallId: toolCallId,
                        approved: call.getBool("approved") ?? true,
                        reason: call.getString("reason"),
                        modifiedArgsJson: call.getString("modifiedArgsJson")
                    )
                } else {
                    delivered = try h.respondToApprovalWithArgs(
                        toolCallId: toolCallId,
                        approved: call.getBool("approved") ?? true,
                        reason: call.getString("reason"),
                        modifiedArgsJson: call.getString("modifiedArgsJson")
                    )
                }
                call.resolve(["delivered": delivered])
            } catch {
                call.reject("respondToApprovalWithArgs failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func respondToProviderRequest(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let requestId = call.getString("requestId"),
                  let responseJson = call.getString("responseJson") else {
                return call.reject("requestId and responseJson are required")
            }
            do {
                try h.respondToProviderRequest(
                    requestId: requestId,
                    responseJson: responseJson,
                    isFinal: call.getBool("isFinal") ?? false,
                    isError: call.getBool("isError") ?? false
                )
                call.resolve()
            } catch {
                call.reject("respondToProviderRequest failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func respondToMcpTool(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let toolCallId = call.getString("toolCallId") else {
                return call.reject("toolCallId is required")
            }
            do {
                try h.respondToMcpTool(
                    toolCallId: toolCallId,
                    resultJson: call.getString("resultJson") ?? "null",
                    isError: call.getBool("isError") ?? false
                )
                call.resolve()
            } catch {
                call.reject("respondToMcpTool failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func respondToCronApproval(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let requestId = call.getString("requestId") else {
                return call.reject("requestId is required")
            }
            do {
                try h.respondToCronApproval(
                    requestId: requestId,
                    approved: call.getBool("approved") ?? false
                )
                call.resolve()
            } catch {
                call.reject("respondToCronApproval failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Auth ─────────────────────────────────────────────────────────────────

    // No getAuthToken: a raw key/token never crosses to JS. getAuthStatus
    // (masked) is the read surface; the engine uses keys internally.

    @objc func setAuthKey(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let key = call.getString("key") else {
                return call.reject("key is required")
            }
            do {
                try h.setAuthKey(
                    key: key,
                    provider: call.getString("provider") ?? "anthropic",
                    authType: call.getString("authType") ?? "api_key"
                )
                call.resolve()
            } catch {
                call.reject("setAuthKey failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func deleteAuth(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                try h.deleteAuth(provider: call.getString("provider") ?? "anthropic")
                call.resolve()
            } catch {
                call.reject("deleteAuth failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func refreshToken(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                // Status only: the refreshed token stays in the engine.
                let result = try h.refreshToken(provider: call.getString("provider") ?? "anthropic")
                call.resolve([
                    "hasKey": result.apiKey != nil,
                    "isOAuth": result.isOauth,
                ])
            } catch {
                call.reject("refreshToken failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func getAuthStatus(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                let result = try h.getAuthStatus(provider: call.getString("provider") ?? "anthropic")
                call.resolve([
                    "hasKey": result.hasKey,
                    "masked": result.masked,
                    "provider": result.provider,
                ])
            } catch {
                call.reject("getAuthStatus failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func exchangeOAuthCode(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let tokenUrl = call.getString("tokenUrl") else {
                return call.reject("tokenUrl is required")
            }
            guard let bodyJson = call.getString("bodyJson") else {
                return call.reject("bodyJson is required")
            }
            do {
                let resultJson = try h.exchangeOauthCode(
                    tokenUrl: tokenUrl,
                    bodyJson: bodyJson,
                    contentType: call.getString("contentType")
                )
                // Parse the JSON string into a dictionary and resolve
                if let data = resultJson.data(using: .utf8),
                   let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    call.resolve(dict)
                } else {
                    call.resolve(["resultJson": resultJson])
                }
            } catch {
                call.reject("exchangeOAuthCode failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Sessions ─────────────────────────────────────────────────────────────

    @objc func listSessions(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                let json = try h.listSessions(agentId: call.getString("agentId") ?? "main")
                call.resolve(["sessionsJson": json])
            } catch {
                call.reject("listSessions failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func loadSession(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let sessKey = call.getString("sessionKey") else {
                return call.reject("sessionKey is required")
            }
            do {
                let json = try h.loadSession(sessionKey: sessKey)
                call.resolve([
                    "sessionKey": sessKey,
                    "messagesJson": json,
                ])
            } catch {
                call.reject("loadSession failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func resumeSession(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let sessKey = call.getString("sessionKey") else {
                return call.reject("sessionKey is required")
            }
            do {
                try h.resumeSession(
                    sessionKey: sessKey,
                    agentId: call.getString("agentId") ?? "main",
                    messagesJson: call.getString("messagesJson"),
                    provider: call.getString("provider"),
                    model: call.getString("model")
                )
                call.resolve()
            } catch {
                call.reject("resumeSession failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func clearSession(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                try h.clearSession()
                call.resolve()
            } catch {
                call.reject("clearSession failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func rewindSession(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let sessionKey = call.getString("sessionKey") else {
                return call.reject("sessionKey is required")
            }
            guard let keep = call.getInt("keepUserTurns"), keep >= 0 else {
                return call.reject("keepUserTurns is required and must be >= 0")
            }
            do {
                let json = try h.rewindSession(
                    sessionKey: sessionKey,
                    keepUserTurns: UInt32(keep),
                    expectedPrompt: call.getString("expectedPrompt")
                )
                call.resolve(Self.jsonObject(json) ?? [:])
            } catch {
                call.reject("rewindSession failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func forkSession(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let source = call.getString("sourceSessionKey") else {
                return call.reject("sourceSessionKey is required")
            }
            let keep = call.getInt("keepUserTurns")
            if let keep = keep, keep < 0 {
                return call.reject("keepUserTurns must be >= 0")
            }
            do {
                let json = try h.forkSession(
                    sourceSessionKey: source,
                    newSessionKey: call.getString("newSessionKey"),
                    keepUserTurns: keep.map { UInt32($0) },
                    expectedPrompt: call.getString("expectedPrompt")
                )
                call.resolve(Self.jsonObject(json) ?? [:])
            } catch {
                call.reject("forkSession failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Tokens, tool rules, attachment purge ─────────────────────────────────

    @objc func countTokens(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let input = call.getString("inputJson") else { return call.reject("inputJson is required") }
            do {
                let json = try h.countTokens(
                    provider: call.getString("provider") ?? "",
                    model: call.getString("model") ?? "",
                    inputJson: input,
                    online: call.getBool("online") ?? false
                )
                call.resolve(Self.jsonObject(json) ?? [:])
            } catch {
                call.reject("countTokens failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func listToolRules(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                call.resolve(Self.jsonObject(try h.listToolRules()) ?? [:])
            } catch {
                call.reject("listToolRules failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func setToolRules(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let tool = call.getString("toolName") else { return call.reject("toolName is required") }
            guard let rule = call.getString("ruleJson") else { return call.reject("ruleJson is required") }
            do {
                call.resolve(Self.jsonObject(try h.setToolRules(toolName: tool, ruleJson: rule)) ?? [:])
            } catch {
                call.reject("setToolRules failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func purgeAttachment(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let spec = call.getString("specJson") else { return call.reject("specJson is required") }
            do {
                call.resolve(Self.jsonObject(try h.purgeAttachment(specJson: spec)) ?? [:])
            } catch {
                call.reject("purgeAttachment failed: \(error.localizedDescription)")
            }
        }
    }

    /// Sub-agents: list/get/spawn/stop/message/retry/delete/memory/settings in one call.
    @objc func subagents(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let request = call.getString("requestJson") else { return call.reject("requestJson is required") }
            do {
                call.resolve(Self.jsonObject(try h.subagents(requestJson: request)) ?? [:])
            } catch {
                call.reject("subagents failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Cron / heartbeat ─────────────────────────────────────────────────────

    @objc func addCronJob(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let inputJson = call.getString("inputJson") else {
                return call.reject("inputJson is required")
            }
            do {
                let json = try h.addCronJob(inputJson: inputJson)
                call.resolve(["recordJson": json])
            } catch {
                call.reject("addCronJob failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func updateCronJob(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let id = call.getString("id") else {
                return call.reject("id is required")
            }
            do {
                try h.updateCronJob(id: id, patchJson: call.getString("patchJson") ?? "{}")
                call.resolve()
            } catch {
                call.reject("updateCronJob failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func removeCronJob(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let id = call.getString("id") else {
                return call.reject("id is required")
            }
            do {
                try h.removeCronJob(id: id)
                call.resolve()
            } catch {
                call.reject("removeCronJob failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func listCronJobs(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                call.resolve(["jobsJson": try h.listCronJobs()])
            } catch {
                call.reject("listCronJobs failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func runCronJob(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let jobId = call.getString("jobId") else {
                return call.reject("jobId is required")
            }
            do {
                try h.runCronJob(jobId: jobId)
                call.resolve()
            } catch {
                call.reject("runCronJob failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func listCronRuns(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                let json = try h.listCronRuns(
                    jobId: call.getString("jobId"),
                    limit: Int64(call.getInt("limit") ?? 100)
                )
                call.resolve(["runsJson": json])
            } catch {
                call.reject("listCronRuns failed: \(error.localizedDescription)")
            }
        }
    }

    /// Foreground catch-up: runs every due cron job immediately, exactly like the
    /// OS-initiated wake, and therefore surfaces its output the same way. Without
    /// the capture step, "wake now" would silently run jobs whose answers never
    /// reach `loadSurfacedMessages()`.
    @objc func handleWake(_ call: CAPPluginCall) {
        withHandle(call) { h in
            let store = NativeAgentWakeStore()
            let source = call.getString("source") ?? "unknown"
            let startedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
            do {
                NativeAgentWakeCapture.installRecordingNotifier(handle: h, store: store)
                defer { NativeAgentWakeCapture.restoreDefaultNotifier(handle: h) }
                try h.handleWake(source: source)
                let captured = NativeAgentWakeCapture.capture(
                    handle: h,
                    store: store,
                    source: source,
                    startedAtMs: startedAtMs
                )
                store.recordWake(source: source, summary: captured.summary, ran: captured.ran, ok: true)
                call.resolve([
                    "ran": captured.ran,
                    "failed": captured.failed,
                    "surfaced": captured.surfaced,
                    "summary": captured.summary,
                ])
            } catch {
                call.reject("handleWake failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Background wakes ─────────────────────────────────────────────────────
    //
    // The engine can *run* a wake (`handle_wake` evaluates every due cron job)
    // but it cannot ask iOS for background runtime — that is the app's job, and
    // this is where the app does it. NativeAgentBackgroundTask explains why a
    // BGProcessingTask; the limits are reported instead of hidden.

    @objc func scheduleBackgroundWakes(_ call: CAPPluginCall) {
        let store = NativeAgentWakeStore()
        var requiresCharging = false
        var schedulerEnabled: Bool?
        var heartbeatMinutes: Int?

        if let h = handle {
            if let json = try? h.getSchedulerConfig(),
               let object = Self.jsonObject(json) {
                requiresCharging = (object["runOnCharging"] as? Bool) ?? false
                schedulerEnabled = object["enabled"] as? Bool
            }
            if let json = try? h.getHeartbeatConfig(),
               let object = Self.jsonObject(json),
               let everyMs = (object["everyMs"] as? NSNumber)?.int64Value, everyMs > 0 {
                heartbeatMinutes = max(Int(everyMs / 60_000), 1)
            }
        }

        let requested = call.getInt("intervalMinutes") ?? heartbeatMinutes ?? store.intervalMinutes
        let outcome = NativeAgentBackgroundTask.schedule(
            intervalMinutes: requested,
            requiresCharging: requiresCharging
        )
        let effective = max(requested, NativeAgentWakeStore.minIntervalMinutes)
        if outcome.ok {
            store.intervalMinutes = effective
            store.requiresCharging = requiresCharging
        }

        var result: [String: Any] = [
            "jobScheduled": outcome.ok,
            "intervalMinutes": effective,
            "requestedIntervalMinutes": requested,
            "requiresCharging": requiresCharging,
            "minIntervalMinutes": NativeAgentWakeStore.minIntervalMinutes,
            "engineGeneration": "0.5.2-public",
            "platform": "ios",
            "mechanism": "BGTaskScheduler BGProcessingTask",
            "taskIdentifier": NativeAgentBackgroundTask.taskIdentifier,
            // iOS picks the moment; earliestBeginDate is only a floor.
            "opportunistic": true,
        ]
        if let schedulerEnabled { result["schedulerEnabled"] = schedulerEnabled }
        if let heartbeatMinutes { result["heartbeatIntervalMinutes"] = heartbeatMinutes }
        if store.engineConfigPath == nil {
            result["reason"] = "wake armed, but the engine config was never persisted — call initialize() so the background wake can rebuild the engine"
        }
        if let reason = outcome.reason { result["reason"] = reason }
        call.resolve(result)
    }

    @objc func cancelBackgroundWakes(_ call: CAPPluginCall) {
        NativeAgentBackgroundTask.cancel()
        call.resolve([
            "jobScheduled": false,
            "jobCancelled": true,
            "intervalMinutes": 0,
            "engineGeneration": "0.5.2-public",
            "platform": "ios",
        ])
    }

    /// Real telemetry: what the scheduler actually holds (`getPendingTaskRequests`),
    /// when it may run, and what the last wake did.
    @objc func getWakeStatus(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            let store = NativeAgentWakeStore()
            var result: [String: Any] = [
                "intervalMinutes": store.intervalMinutes,
                "requiresCharging": store.requiresCharging,
                "minIntervalMinutes": NativeAgentWakeStore.minIntervalMinutes,
                "engineGeneration": "0.5.2-public",
                "platform": "ios",
                "mechanism": "BGTaskScheduler BGProcessingTask",
                "taskIdentifier": NativeAgentBackgroundTask.taskIdentifier,
                "permitted": NativeAgentBackgroundTask.permissionConfigured,
                "opportunistic": true,
                "unreadSurfaced": store.unreadCount(),
                "lastWakeRan": store.lastWakeRan,
                "lastWakeOk": store.lastWakeOk,
                "lastWakeAt": store.lastWakeAt ?? NSNull(),
                "lastWakeSource": store.lastWakeSource ?? NSNull(),
                "lastWakeSummary": store.lastWakeSummary ?? NSNull(),
            ]

            let handle = self.handle
            result["engineInitialized"] = handle != nil
            result["pendingTasks"] = NSNull()
            result["enabledCronJobs"] = NSNull()
            result["dueCronJobs"] = NSNull()
            if let handle, let jobsJson = try? handle.listCronJobs() {
                let cron = NativeAgentWakeCapture.cronSummary(jobsJson)
                result["enabledCronJobs"] = cron.enabled
                result["dueCronJobs"] = cron.due
                result["pendingTasks"] = cron.due
            }

            NativeAgentBackgroundTask.pendingEarliestBeginDate { earliest in
                result["jobScheduled"] = earliest != nil
                if let earliest {
                    result["nextRunApproxMs"] = Int(earliest.timeIntervalSince1970 * 1000)
                } else {
                    result["nextRunApproxMs"] = NSNull()
                }
                if !NativeAgentBackgroundTask.permissionConfigured {
                    result["reason"] = "Info.plist is missing BGTaskSchedulerPermittedIdentifiers containing '\(NativeAgentBackgroundTask.taskIdentifier)'"
                }
                call.resolve(result)
            }
        }
    }

    @objc func loadSurfacedMessages(_ call: CAPPluginCall) {
        let store = NativeAgentWakeStore()
        let limit = min(max(call.getInt("limit") ?? 50, 1), NativeAgentWakeStore.maxRecords)
        let markRead = call.getBool("markRead") ?? false
        DispatchQueue.global(qos: .userInitiated).async {
            let page = store.load(limit: limit, markRead: markRead)
            call.resolve([
                "messagesJson": page.messagesJson,
                "count": page.count,
                "unread": page.unread,
                "limit": limit,
                "markRead": markRead,
                "engineGeneration": "0.5.2-public",
                "platform": "ios",
                "lastWakeAt": store.lastWakeAt ?? NSNull(),
                "lastWakeSource": store.lastWakeSource ?? NSNull(),
                "lastWakeSummary": store.lastWakeSummary ?? NSNull(),
            ])
        }
    }

    @objc func clearSurfacedMessages(_ call: CAPPluginCall) {
        let store = NativeAgentWakeStore()
        DispatchQueue.global(qos: .userInitiated).async {
            let cleared = store.clear()
            call.resolve([
                "cleared": cleared,
                "unread": 0,
                "engineGeneration": "0.5.2-public",
                "platform": "ios",
            ])
        }
    }

    /// Small helper shared by the wake methods that read engine JSON.
    private static func jsonObject(_ json: String) -> [String: Any]? {
        guard let data = json.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    @objc func getSchedulerConfig(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                let schedulerJson = try h.getSchedulerConfig()
                let heartbeatJson = try h.getHeartbeatConfig()
                call.resolve([
                    "schedulerJson": schedulerJson,
                    "heartbeatJson": heartbeatJson,
                ])
            } catch {
                call.reject("getSchedulerConfig failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func setSchedulerConfig(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                try h.setSchedulerConfig(configJson: call.getString("configJson") ?? "{}")
                call.resolve()
            } catch {
                call.reject("setSchedulerConfig failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func setHeartbeatConfig(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                try h.setHeartbeatConfig(configJson: call.getString("configJson") ?? "{}")
                call.resolve()
            } catch {
                call.reject("setHeartbeatConfig failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Skills ───────────────────────────────────────────────────────────────

    @objc func addSkill(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let inputJson = call.getString("inputJson") else {
                return call.reject("inputJson is required")
            }
            do {
                let json = try h.addSkill(inputJson: inputJson)
                call.resolve(["recordJson": json])
            } catch {
                call.reject("addSkill failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func updateSkill(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let id = call.getString("id") else {
                return call.reject("id is required")
            }
            do {
                try h.updateSkill(id: id, patchJson: call.getString("patchJson") ?? "{}")
                call.resolve()
            } catch {
                call.reject("updateSkill failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func removeSkill(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let id = call.getString("id") else {
                return call.reject("id is required")
            }
            do {
                try h.removeSkill(id: id)
                call.resolve()
            } catch {
                call.reject("removeSkill failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func listSkills(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                call.resolve(["skillsJson": try h.listSkills()])
            } catch {
                call.reject("listSkills failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func startSkill(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let skillId = call.getString("skillId") else {
                return call.reject("skillId is required")
            }
            do {
                let sessKey = try h.startSkill(
                    skillId: skillId,
                    configJson: call.getString("configJson") ?? "{}",
                    provider: call.getString("provider")
                )
                call.resolve(["sessionKey": sessKey])
            } catch {
                call.reject("startSkill failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func endSkill(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let skillId = call.getString("skillId") else {
                return call.reject("skillId is required")
            }
            do {
                try h.endSkill(skillId: skillId)
                call.resolve()
            } catch {
                call.reject("endSkill failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Tool Permissions ──────────────────────────────────────────────────────

    @objc func seedToolPermissions(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let defaultsJson = call.getString("defaultsJson") else {
                return call.reject("defaultsJson is required")
            }
            do {
                let count = try h.seedToolPermissions(defaultsJson: defaultsJson)
                call.resolve(["seeded": Int(count)])
            } catch {
                call.reject("seedToolPermissions failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func setToolPermission(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let toolName = call.getString("toolName"),
                  let permission = call.getString("permission") else {
                return call.reject("toolName and permission are required")
            }
            let enabled = call.getBool("enabled") ?? true
            do {
                try h.setToolPermission(toolName: toolName, permission: permission, enabled: enabled)
                call.resolve()
            } catch {
                call.reject("setToolPermission failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func listToolPermissions(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                call.resolve(["permissionsJson": try h.listToolPermissions()])
            } catch {
                call.reject("listToolPermissions failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func resetToolPermissions(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                try h.resetToolPermissions()
                call.resolve()
            } catch {
                call.reject("resetToolPermissions failed: \(error.localizedDescription)")
            }
        }
    }

    // ── MCP ──────────────────────────────────────────────────────────────────

    @objc func startMcp(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                let count = try h.startMcp(toolsJson: call.getString("toolsJson") ?? "[]")
                call.resolve(["toolCount": Int(count)])
            } catch {
                call.reject("startMcp failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func restartMcp(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                let count = try h.restartMcp(toolsJson: call.getString("toolsJson") ?? "[]")
                call.resolve(["toolCount": Int(count)])
            } catch {
                call.reject("restartMcp failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func removeMcpTools(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                let count = try h.removeMcpTools(namesJson: call.getString("namesJson") ?? "[]")
                call.resolve(["toolCount": Int(count)])
            } catch {
                call.reject("removeMcpTools failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Models ───────────────────────────────────────────────────────────────

    @objc func getModels(_ call: CAPPluginCall) {
        withHandle(call) { h in
            do {
                let json = try h.getModels(provider: call.getString("provider") ?? "anthropic")
                call.resolve(["modelsJson": json])
            } catch {
                call.reject("getModels failed: \(error.localizedDescription)")
            }
        }
    }

    // ── Tools ────────────────────────────────────────────────────────────────

    @objc func invokeTool(_ call: CAPPluginCall) {
        withHandle(call) { h in
            guard let toolName = call.getString("toolName") else {
                return call.reject("toolName is required")
            }
            do {
                let resultJson = try h.invokeTool(
                    toolName: toolName,
                    argsJson: call.getString("argsJson") ?? "{}"
                )
                call.resolve(["resultJson": resultJson])
            } catch {
                call.reject("invokeTool failed: \(error.localizedDescription)")
            }
        }
    }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/// Wraps the global UniFFI `initWorkspace(config:)` to avoid Swift name
/// collision with the `@objc func initWorkspace(_ call:)` instance method.
private func callInitWorkspace(config: InitConfig) throws {
    try initWorkspace(config: config)
}

// ── Event bridge ─────────────────────────────────────────────────────────────

/// Bridges Rust NativeEventCallback → Capacitor notifyListeners
class NativeAgentEventBridge: NativeEventCallback {
    private weak var plugin: NativeAgentPlugin?

    init(plugin: NativeAgentPlugin) {
        self.plugin = plugin
    }

    func onEvent(eventType: String, payloadJson: String) {
        plugin?.notifyListeners("nativeAgentEvent", data: [
            "eventType": eventType,
            "payloadJson": payloadJson,
        ])
    }
}
