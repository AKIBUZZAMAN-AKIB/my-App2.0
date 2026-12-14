import Foundation

/// F4b: cleartext streams only to a local endpoint (loopback / private LAN /
/// local name, e.g. a local LLM) — the same rule the provider-URL validator
/// uses. Link-local (169.254.0.0/16, cloud metadata), CGNAT and 0.0.0.0 are
/// deliberately not "local".
func isLocalStreamHost(_ host: String?) -> Bool {
    guard let host else { return false }
    let h = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased()
    if h == "localhost" || h.hasSuffix(".localhost") || h.hasSuffix(".local") { return true }
    let octets = h.split(separator: ".").map { Int($0) }
    if octets.count == 4, octets.allSatisfy({ $0 != nil && (0...255).contains($0!) }) {
        let a = octets[0]!, b = octets[1]!
        return a == 127 || a == 10 || (a == 172 && (16...31).contains(b)) || (a == 192 && b == 168)
    }
    // IPv6 loopback / unique-local fc00::/7.
    return h.contains(":") && (h == "::1" || h.hasPrefix("fc") || h.hasPrefix("fd"))
}

final class NativeStreamDelegate: NSObject, URLSessionDataDelegate {
    let streamId: String
    let format: String
    var onData: (([String: Any]) -> Void)?
    var onEnd: ((Int?) -> Void)?
    var onError: ((String, Int?) -> Void)?
    private var status: Int?
    private var pending = ""
    private var ended = false
    private let allowRedirects: Bool

    init(streamId: String, format: String, allowRedirects: Bool = true) {
        self.streamId = streamId
        self.format = format
        self.allowRedirects = allowRedirects
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // Never follow an https->http downgrade (headers would go cleartext),
        // except to a local endpoint where cleartext was already allowed.
        let downgrade = response.url?.scheme?.lowercased() == "https"
            && request.url?.scheme?.lowercased() == "http"
            && !isLocalStreamHost(request.url?.host)
        completionHandler(allowRedirects && !downgrade ? request : nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        status = (response as? HTTPURLResponse)?.statusCode
        if let code = status, !(200...299).contains(code) {
            ended = true
            onError?("HTTP \(code)", code)
            completionHandler(.cancel)
        } else {
            completionHandler(.allow)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !ended else { return }
        pending += String(decoding: data, as: UTF8.self).replacingOccurrences(of: "\r\n", with: "\n")
        if format == "text" {
            onData?(["data": pending, "format": format]); pending = ""; return
        }
        let separator = format == "sse" ? "\n\n" : "\n"
        while let range = pending.range(of: separator) {
            let block = String(pending[..<range.lowerBound])
            pending = String(pending[range.upperBound...])
            if format == "ndjson" {
                if !block.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { onData?(["data": block, "format": format]) }
            } else if let event = parseSSE(block) { onData?(event) }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard !ended else { return }
        ended = true
        if let error = error as NSError?, error.code != NSURLErrorCancelled { onError?(error.localizedDescription, status) }
        else if error == nil {
            if !pending.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if format == "sse", let event = parseSSE(pending) { onData?(event) }
                else { onData?(["data": pending, "format": format]) }
            }
            onEnd?(status)
        }
    }

    private func parseSSE(_ block: String) -> [String: Any]? {
        var values: [String] = []
        var name: String?
        var id: String?
        for line in block.split(separator: "\n", omittingEmptySubsequences: false).map(String.init) {
            if line.isEmpty || line.hasPrefix(":") { continue }
            let pieces = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            let field = pieces[0]
            let value = pieces.count > 1 ? pieces[1].replacingOccurrences(of: "^ ", with: "", options: .regularExpression) : ""
            if field == "data" { values.append(value) }
            else if field == "event" { name = value }
            else if field == "id" { id = value }
        }
        if values.isEmpty && name == nil && id == nil { return nil }
        var result: [String: Any] = ["data": values.joined(separator: "\n"), "format": format]
        if let name { result["event"] = name }
        if let id { result["id"] = id }
        return result
    }
}
