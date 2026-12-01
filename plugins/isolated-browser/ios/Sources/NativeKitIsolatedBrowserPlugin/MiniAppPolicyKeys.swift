import Foundation

/// Argument-derived policy keys for keyed broker methods, mirroring
/// bridge/mini-app-native-policy.ts (the parity test runs the same vectors against both).
///
///   identity.getToken / identity.request  ->  identity:<service>
///   apps.send / apps.request              ->  msg:<fromApp>><toApp>:<topic>
///   data.read                             ->  share:<readerApp>><ownerApp>:<key>
///   data.sharedGet / data.sharedList      ->  sread:<readerApp>><ownerApp>:<store>
///   data.sharedSet / data.sharedDelete    ->  swrite:<readerApp>><ownerApp>:<store>
///
/// sread / swrite keys are never manifest-declared; they are allowed only while the reader's
/// policy record holds them as share grants the user confirmed in native trusted UI.
///
/// The sender id always comes from the authenticated session, never from the page.
enum MiniAppPolicyKeys {
    static let maxIdLength = 120
    static let maxTopicLength = 64
    static let maxPolicyKeyLength = 320

    private static func matches(_ value: String, _ pattern: String) -> Bool {
        value.range(of: pattern, options: .regularExpression) != nil
    }

    static func isAppId(_ value: String?) -> Bool {
        guard let value = value, value.count <= maxIdLength else { return false }
        return matches(value, "^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$")
    }

    static func isTopic(_ value: String?) -> Bool {
        guard let value = value, value.count <= maxTopicLength else { return false }
        return matches(value, "^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$")
    }

    static func isService(_ value: String?) -> Bool {
        guard let value = value else { return false }
        return matches(value, "^[a-z][a-z0-9-]{0,39}$")
    }

    /// The key for a keyed call, or nil when the arguments are malformed (callers deny).
    static func key(kind: String, appId: String, first: String?, second: String?) -> String? {
        if kind == "identity" { return isService(first) ? "identity:\(first!)" : nil }
        if kind == "message" {
            guard isAppId(appId), isAppId(first), isTopic(second) else { return nil }
            return "msg:\(appId)>\(first!):\(second!)"
        }
        if kind == "share" {
            guard isAppId(appId), isAppId(first), isTopic(second), appId != first else { return nil }
            return "share:\(appId)>\(first!):\(second!)"
        }
        if kind == "sread" || kind == "swrite" {
            guard isAppId(appId), isAppId(first), isTopic(second), appId != first else { return nil }
            return "\(kind):\(appId)>\(first!):\(second!)"
        }
        return nil
    }

    /// True for sread: / swrite: keys (key-based shared storage grants).
    static func isStoreGrant(_ key: String) -> Bool {
        (key.hasPrefix("sread:") || key.hasPrefix("swrite:")) && capability(for: key) == "dataSharing"
    }

    /// The reader app of a well-formed sread: / swrite: key, else nil.
    static func grantReader(_ key: String) -> String? {
        guard isStoreGrant(key), let colon = key.firstIndex(of: ":") else { return nil }
        let body = key[key.index(after: colon)...]
        guard let arrow = body.firstIndex(of: ">") else { return nil }
        return String(body[..<arrow])
    }

    /// Capability for a keyed key, or nil when it is not a well-formed keyed key.
    static func capability(for key: String) -> String? {
        guard key.count <= maxPolicyKeyLength else { return nil }
        if key.hasPrefix("identity:") { return isService(String(key.dropFirst(9))) ? "identity" : nil }
        if key.hasPrefix("msg:") {
            let body = String(key.dropFirst(4))
            guard let arrow = body.firstIndex(of: ">"), arrow != body.startIndex else { return nil }
            let rest = body[body.index(after: arrow)...]
            guard let colon = rest.firstIndex(of: ":"), colon != rest.startIndex else { return nil }
            let from = String(body[..<arrow])
            let to = String(rest[..<colon])
            let topic = String(rest[rest.index(after: colon)...])
            return isAppId(from) && isAppId(to) && isTopic(topic) ? "messaging" : nil
        }
        if key.hasPrefix("share:") {
            let body = String(key.dropFirst(6))
            guard let arrow = body.firstIndex(of: ">"), arrow != body.startIndex else { return nil }
            let rest = body[body.index(after: arrow)...]
            guard let colon = rest.firstIndex(of: ":"), colon != rest.startIndex else { return nil }
            let reader = String(body[..<arrow])
            let owner = String(rest[..<colon])
            let name = String(rest[rest.index(after: colon)...])
            return isAppId(reader) && isAppId(owner) && isTopic(name) && reader != owner ? "dataSharing" : nil
        }
        if key.hasPrefix("sread:") || key.hasPrefix("swrite:") {
            guard let prefixEnd = key.firstIndex(of: ":") else { return nil }
            let body = String(key[key.index(after: prefixEnd)...])
            guard let arrow = body.firstIndex(of: ">"), arrow != body.startIndex else { return nil }
            let rest = body[body.index(after: arrow)...]
            guard let colon = rest.firstIndex(of: ":"), colon != rest.startIndex else { return nil }
            let reader = String(body[..<arrow])
            let owner = String(rest[..<colon])
            let store = String(rest[rest.index(after: colon)...])
            return isAppId(reader) && isAppId(owner) && isTopic(store) && reader != owner ? "dataSharing" : nil
        }
        return nil
    }

    static func isKeyed(_ key: String) -> Bool { capability(for: key) != nil }
}
