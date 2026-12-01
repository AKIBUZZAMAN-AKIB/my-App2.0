import Foundation
import Security

/// Native, host-only mini-app permission policy store (the policy decision point).
///
/// Each app's record is a JSON blob in the Keychain (generic password,
/// AfterFirstUnlockThisDeviceOnly). Host JavaScript has no API that writes a grant here:
/// it can register an app (which only ever produces ask / block) and lower a decision.
/// Raising a decision (block to ask, ask to allow, enabling an app) is applied only after
/// the user confirms it in a native alert.
///
/// Deny by default: no record blocks every call, an unreadable record is treated as
/// "everything blocked", unrequested capabilities are blocked and requested ones start at
/// ask. Nothing starts at allow.
enum MiniAppPolicyStore {
    static let allow = "allow"
    static let ask = "ask"
    static let block = "block"
    static let inherit = "inherit"

    private static let service = "dev.nativekit.miniapp.policy.v1"
    private static let installMarker = "dev.nativekit.miniapp.policy.v1.installed"
    private static let maxMethodOverrides = 512
    private static let maxDeclaredKeys = 64
    private static let lock = NSLock()

    static func isDecision(_ value: String?) -> Bool {
        value == allow || value == ask || value == block
    }

    static func rank(_ value: String?) -> Int {
        if value == allow { return 2 }
        if value == ask { return 1 }
        return 0
    }

    static func isKnownCapability(_ capability: String) -> Bool {
        MiniAppMethodCapabilities.capabilities.contains(capability)
    }

    /// Capability for a policy key: a broker method, location.watch / http.stream, or events.<name>.
    static func capabilityForPolicyMethod(_ method: String) -> String? {
        if let keyed = MiniAppPolicyKeys.capability(for: method) { return keyed }
        if let capability = MiniAppMethodCapabilities.methods[method] { return capability }
        if method.hasPrefix("events.") { return MiniAppMethodCapabilities.subscriptions[String(method.dropFirst(7))] }
        return MiniAppMethodCapabilities.subscriptions[method]
    }

    static func get(_ appId: String) -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }
        resetIfFreshInstall()
        return load(appId)
    }

    /// Creates the record on first sight, or reconciles it with a new package. Never grants.
    /// declaredKeys are the keyed policy keys (identity:<service>, msg:<from>><to>:<topic>) the
    /// package manifest declares. A keyed call whose key is not declared is always blocked.
    /// Message keys must name this app as the sender.
    static func register(appId: String, integrity: String, requested: [String], declaredKeys: [String] = [], legacy: [String: Any]?) throws -> [String: Any] {
        var declared: [String] = []
        for key in declaredKeys where declared.count < maxDeclaredKeys && MiniAppPolicyKeys.isKeyed(key) && !declared.contains(key) {
            if key.hasPrefix("msg:") && !key.hasPrefix("msg:\(appId)>") { continue }
            declared.append(key)
        }
        declared.sort()
        lock.lock()
        defer { lock.unlock() }
        resetIfFreshInstall()
        let requestedSet = Set(requested.filter { isKnownCapability($0) })
        var record: [String: Any]
        if let existing = load(appId) {
            record = existing
            var capabilities = record["capabilityDecisions"] as? [String: Any] ?? [:]
            var methods = record["methodDecisions"] as? [String: Any] ?? [:]
            let previouslyRequested = Set(record["requested"] as? [String] ?? [])
            let packageChanged = (record["integrity"] as? String) != integrity
            let failClosed = record["failClosed"] as? Bool ?? false
            for capability in MiniAppMethodCapabilities.capabilities {
                var current = capabilities[capability] as? String ?? block
                if !isDecision(current) { current = block }
                if !requestedSet.contains(capability) { current = block }
                else if !previouslyRequested.contains(capability) && !failClosed { current = ask }
                else if packageChanged && current == allow { current = ask }
                capabilities[capability] = current
            }
            if packageChanged { methods = methods.filter { ($0.value as? String) != allow } }
            record["capabilityDecisions"] = capabilities
            record["methodDecisions"] = methods
            record["integrity"] = integrity
        } else {
            var capabilities: [String: Any] = [:]
            for capability in MiniAppMethodCapabilities.capabilities { capabilities[capability] = requestedSet.contains(capability) ? ask : block }
            var methods: [String: Any] = [:]
            var enabled = true
            if let legacy = legacy {
                // Only the restrictive parts of a pre-native JS policy are trusted.
                if let legacyEnabled = legacy["enabled"] as? Bool, !legacyEnabled { enabled = false }
                if let legacyCapabilities = legacy["capabilityDecisions"] as? [String: Any] {
                    for capability in MiniAppMethodCapabilities.capabilities where (legacyCapabilities[capability] as? String) == block {
                        capabilities[capability] = block
                    }
                }
                if let legacyMethods = legacy["methodDecisions"] as? [String: Any] {
                    for (key, value) in legacyMethods where methods.count < maxMethodOverrides && key.count <= 200 && (value as? String) == block && capabilityForPolicyMethod(key) != nil {
                        methods[key] = block
                    }
                }
            }
            record = [
                "version": 1,
                "appId": appId,
                "integrity": integrity,
                "enabled": enabled,
                "capabilityDecisions": capabilities,
                "methodDecisions": methods
            ]
        }
        record["requested"] = MiniAppMethodCapabilities.capabilities.filter { requestedSet.contains($0) }
        if let methods = record["methodDecisions"] as? [String: Any] {
            // Decisions for a service or route the package no longer declares are dropped.
            record["methodDecisions"] = methods.filter { !MiniAppPolicyKeys.isKeyed($0.key) || declared.contains($0.key) }
        }
        record["declared"] = declared
        // Share grants (sread:/swrite:) survive package updates like persisted URI grants, but
        // only for this reader, and they all go when the package stops requesting dataSharing.
        if requestedSet.contains("dataSharing") {
            let kept = (record["shareGrants"] as? [String] ?? []).filter { MiniAppPolicyKeys.grantReader($0) == appId }
            record["shareGrants"] = Array(Array(Set(kept)).sorted().prefix(maxShareGrants))
        } else {
            record["shareGrants"] = [String]()
        }
        try save(appId, record)
        return record
    }

    static let maxShareGrants = 128

    /// Adds share grants for this reader. Only called after the user confirmed the redemption
    /// in native trusted UI (NativeKitIsolatedBrowserPlugin.policyAddShareGrant).
    static func addShareGrants(appId: String, keys: [String]) throws -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        guard var record = load(appId) else { throw policyError("No native policy exists for this app") }
        guard (record["requested"] as? [String] ?? []).contains("dataSharing") else { throw policyError("The app does not request dataSharing") }
        var grants = Set(record["shareGrants"] as? [String] ?? [])
        for key in keys {
            guard MiniAppPolicyKeys.grantReader(key) == appId else { throw policyError("Invalid share grant") }
            if !grants.contains(key) && grants.count >= maxShareGrants { throw policyError("Too many share grants") }
            grants.insert(key)
        }
        record["shareGrants"] = grants.sorted()
        try save(appId, record)
        return record
    }

    /// Removes share grants (owner revoke, reader release). Lowering: no prompt.
    static func removeShareGrants(appId: String, keys: [String]) throws -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }
        guard var record = load(appId) else { return nil }
        let drop = Set(keys)
        record["shareGrants"] = (record["shareGrants"] as? [String] ?? []).filter { !drop.contains($0) }.sorted()
        try save(appId, record)
        return record
    }

    static func hasShareGrants(_ record: [String: Any]?, keys: [String]) -> Bool {
        guard let record = record else { return false }
        let grants = Set(record["shareGrants"] as? [String] ?? [])
        return keys.allSatisfy { grants.contains($0) }
    }

    /// The effective decision for one call. Disabled apps and unknown values are blocked.
    static func decide(_ record: [String: Any]?, method: String, capability: String) -> String {
        guard let record = record, record["enabled"] as? Bool == true else { return block }
        return effectiveIgnoringEnabled(record, method: method, capability: capability)
    }

    static func effectiveIgnoringEnabled(_ record: [String: Any], method: String, capability: String) -> String {
        if MiniAppPolicyKeys.isStoreGrant(method) {
            // Key-based shared storage: allowed only for this record's reader, only while it
            // holds the exact grant, and never while dataSharing is blocked.
            guard capability == "dataSharing",
                  MiniAppPolicyKeys.grantReader(method) == (record["appId"] as? String ?? ""),
                  (record["shareGrants"] as? [String] ?? []).contains(method) else { return block }
            let decision = (record["capabilityDecisions"] as? [String: Any] ?? [:])["dataSharing"] as? String
            return isDecision(decision) && decision != block ? allow : block
        }
        if MiniAppPolicyKeys.isKeyed(method) {
            let declared = record["declared"] as? [String] ?? []
            if !declared.contains(method) || MiniAppPolicyKeys.capability(for: method) != capability { return block }
        }
        if let methods = record["methodDecisions"] as? [String: Any], let override = methods[method] as? String, isDecision(override) {
            return override
        }
        let capabilities = record["capabilityDecisions"] as? [String: Any] ?? [:]
        let decision = capabilities[capability] as? String
        return isDecision(decision) ? decision! : block
    }

    /// True when the change would make any call more permissive than it is now.
    static func isEscalation(_ record: [String: Any], capability: String?, method: String?, decision: String) -> Bool {
        let capabilities = record["capabilityDecisions"] as? [String: Any] ?? [:]
        if let method = method {
            let methodCapability = capabilityForPolicyMethod(method) ?? ""
            let before = effectiveIgnoringEnabled(record, method: method, capability: methodCapability)
            let after = decision == inherit ? (capabilities[methodCapability] as? String ?? block) : decision
            return rank(after) > rank(before)
        }
        let before = capabilities[capability ?? ""] as? String ?? block
        return rank(decision) > rank(before)
    }

    static func applyDecision(appId: String, capability: String?, method: String?, decision: String) throws -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        guard var record = load(appId) else { throw policyError("No native policy exists for this app") }
        if let method = method {
            guard !method.isEmpty, method.count <= 200 || (method.count <= MiniAppPolicyKeys.maxPolicyKeyLength && MiniAppPolicyKeys.isKeyed(method)), capabilityForPolicyMethod(method) != nil else { throw policyError("Unknown method") }
            guard !MiniAppPolicyKeys.isStoreGrant(method) else { throw policyError("Share grants change only through policyAddShareGrant / policyRemoveShareGrant") }
            var methods = record["methodDecisions"] as? [String: Any] ?? [:]
            if decision == inherit { methods.removeValue(forKey: method) }
            else if isDecision(decision) {
                if methods[method] == nil && methods.count >= maxMethodOverrides { throw policyError("Too many method overrides") }
                methods[method] = decision
            } else { throw policyError("Decision must be inherit, allow, ask, or block") }
            record["methodDecisions"] = methods
        } else {
            guard let capability = capability, isKnownCapability(capability) else { throw policyError("Unknown capability") }
            guard isDecision(decision) else { throw policyError("Decision must be allow, ask, or block") }
            var capabilities = record["capabilityDecisions"] as? [String: Any] ?? [:]
            capabilities[capability] = decision
            record["capabilityDecisions"] = capabilities
        }
        record.removeValue(forKey: "failClosed")
        try save(appId, record)
        return record
    }

    static func setEnabled(appId: String, enabled: Bool) throws -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        guard var record = load(appId) else { throw policyError("No native policy exists for this app") }
        record["enabled"] = enabled
        try save(appId, record)
        return record
    }

    static func remove(_ appId: String) {
        lock.lock()
        defer { lock.unlock() }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: appId
        ]
        SecItemDelete(query as CFDictionary)
    }

    /// A copy safe to hand to host JS (read-only mirror for the UI).
    static func publicView(_ record: [String: Any]) -> [String: Any] {
        [
            "appId": record["appId"] as? String ?? "",
            "integrity": record["integrity"] as? String ?? "",
            "enabled": record["enabled"] as? Bool ?? false,
            "capabilityDecisions": record["capabilityDecisions"] as? [String: Any] ?? [:],
            "methodDecisions": record["methodDecisions"] as? [String: Any] ?? [:],
            "requested": record["requested"] as? [String] ?? [],
            "declared": record["declared"] as? [String] ?? [],
            "shareGrants": record["shareGrants"] as? [String] ?? [],
            "failClosed": record["failClosed"] as? Bool ?? false,
            "source": "native"
        ]
    }

    // MARK: - Keychain

    /// Keychain items outlive an app uninstall; a fresh install must not inherit old grants.
    private static func resetIfFreshInstall() {
        let defaults = UserDefaults.standard
        if defaults.bool(forKey: installMarker) { return }
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
        SecItemDelete(query as CFDictionary)
        defaults.set(true, forKey: installMarker)
    }

    private static func load(_ appId: String) -> [String: Any]? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: appId,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess,
              let data = item as? Data,
              let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              record["appId"] as? String == appId else { return failClosed(appId) }
        return record
    }

    private static func save(_ appId: String, _ input: [String: Any]) throws {
        var record = input
        record["updatedAt"] = Int(Date().timeIntervalSince1970 * 1000)
        let data = try JSONSerialization.data(withJSONObject: record)
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: appId
        ]
        let update: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        var status = SecItemUpdate(base as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var add = base
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw policyError("The native policy could not be saved (\(status))") }
    }

    private static func failClosed(_ appId: String) -> [String: Any] {
        var capabilities: [String: Any] = [:]
        for capability in MiniAppMethodCapabilities.capabilities { capabilities[capability] = block }
        return [
            "version": 1,
            "appId": appId,
            "integrity": "",
            "enabled": true,
            "capabilityDecisions": capabilities,
            "methodDecisions": [String: Any](),
            "requested": [String](),
            "failClosed": true
        ]
    }

    private static func policyError(_ message: String) -> NSError {
        NSError(domain: "MiniAppPolicyStore", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}

/// Classifies a mini-app RPC envelope natively, before host JavaScript sees it.
enum MiniAppPolicyGate {
    static let channel = "nativekit-app-browser-v1"

    enum Kind { case control, call, unknown, malformed }

    struct Classified {
        let kind: Kind
        let id: Any?
        let method: String
        let policyMethod: String
        let capability: String
        let summary: String
    }

    /// Broker calls that reach a remote server for the app. A sandboxed session may use none of them.
    static let networkMethods: Set<String> = ["http.request", "http.get", "http.post", "http.stream", "transfer.download", "transfer.upload", "browser.open"]

    static func classify(_ request: String, appId: String = "") -> Classified {
        guard let data = request.data(using: .utf8),
              let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return Classified(kind: .malformed, id: nil, method: "", policyMethod: "", capability: "", summary: "")
        }
        let id = message["id"]
        let method = message["method"] as? String ?? ""
        guard message["channel"] as? String == channel, message["direction"] as? String == "request", !method.isEmpty, method.count <= 200 else {
            return Classified(kind: .malformed, id: id, method: method, policyMethod: "", capability: "", summary: "")
        }
        let args = message["args"] as? [Any] ?? []
        if MiniAppMethodCapabilities.control.contains(method) {
            return Classified(kind: .control, id: id, method: method, policyMethod: method, capability: "broker", summary: "")
        }
        if let keyedKind = MiniAppMethodCapabilities.keyed[method] {
            let first = args.count > 0 ? args[0] as? String : nil
            let second = args.count > 1 ? args[1] as? String : nil
            guard let capability = MiniAppMethodCapabilities.methods[method],
                  let key = MiniAppPolicyKeys.key(kind: keyedKind, appId: appId, first: first, second: second) else {
                return Classified(kind: .unknown, id: id, method: method, policyMethod: method, capability: "", summary: "")
            }
            let summary = keyedKind == "identity" ? "Sign in to service: \(first!)"
                : keyedKind == "share" ? "Read \"\(second!)\" shared by \(first!)"
                : keyedKind == "sread" ? "Read the \"\(second!)\" storage shared by \(first!)"
                : keyedKind == "swrite" ? "Write to the \"\(second!)\" storage shared by \(first!)"
                : "Send to \(first!) (topic \(second!))"
            return Classified(kind: .call, id: id, method: method, policyMethod: key, capability: capability, summary: summary)
        }
        if method == "@subscribe" {
            let eventName = args.first as? String ?? ""
            guard let capability = MiniAppMethodCapabilities.subscriptions[eventName] else {
                return Classified(kind: .unknown, id: id, method: method, policyMethod: method, capability: "", summary: "")
            }
            let policyMethod = eventName == "location.watch" || eventName == "http.stream" ? eventName : "events.\(eventName)"
            return Classified(kind: .call, id: id, method: method, policyMethod: policyMethod, capability: capability, summary: "Subscribe to \(eventName)")
        }
        guard let capability = MiniAppMethodCapabilities.methods[method] else {
            return Classified(kind: .unknown, id: id, method: method, policyMethod: method, capability: "", summary: "")
        }
        return Classified(kind: .call, id: id, method: method, policyMethod: method, capability: capability, summary: summarize(args))
    }

    static func summarize(_ args: [Any]) -> String {
        if args.isEmpty { return "No arguments" }
        if let object = args.first as? [String: Any] {
            if let url = object["url"] as? String, let host = URL(string: url)?.host, !host.isEmpty { return "Host: \(host)" }
            let names = object.keys.sorted().prefix(6).map { String($0.prefix(40)) }
            if !names.isEmpty { return "Fields: " + names.joined(separator: ", ") }
        }
        return args.count == 1 ? "1 argument" : "\(args.count) arguments"
    }

    /// The response envelope the in-app broker client expects for a natively denied call.
    static func denial(token: String, id: Any?, code: String, message: String) -> String {
        let response: [String: Any] = [
            "channel": channel,
            "token": token,
            "direction": "response",
            "id": id ?? NSNull(),
            "ok": false,
            "error": ["message": message, "code": code]
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: response), let json = String(data: data, encoding: .utf8) else { return "{}" }
        return json
    }
}
