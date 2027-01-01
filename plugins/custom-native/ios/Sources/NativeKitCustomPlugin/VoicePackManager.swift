import Foundation
import CryptoKit

/// Downloadable TinyASR language packs (Apache-2.0, Telegram Messenger).
/// Mirrors Android VoicePackManager and bridge/voice-packs.ts — keep the
/// pinned catalog in sync. Packs live in Application Support/voice-packs,
/// outside the agent workspace. Downloads are verified (exact size +
/// SHA-256) before being moved into place; a pack alone never means
/// offline recognition until the TinyASR engine library ships.
final class VoicePackManager {
    struct PackFile { let name: String; let size: Int64; let sha256: String }
    struct Pack { let id: String; let label: String; let languages: [String]; let files: [PackFile]
        var total: Int64 { files.reduce(0) { $0 + $1.size } }
    }

    static let revision = "688bb321efd4609a4ff1378647faba0a6ce4e48e"
    private static let base = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/\(revision)/models/"
    private static let vad = PackFile(name: "silero_vad.onnx.gz", size: 1936861,
        sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13")
    static let catalog: [Pack] = [
        Pack(id: "bn", label: "বাংলা (Bengali)", languages: ["bn", "bn-BD", "bn-IN"], files: [
            PackFile(name: "bn.tzf.gz", size: 35834382,
                sha256: "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791"), vad]),
        Pack(id: "en-es-it-pt", label: "English (plus Spanish, Italian, Portuguese)",
             languages: ["en", "en-US", "en-GB", "es", "it", "pt"], files: [
            PackFile(name: "en-es-it-pt.tzf.gz", size: 32201841,
                sha256: "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20"), vad]),
    ]

    private var root: URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return support.appendingPathComponent("voice-packs", isDirectory: true)
    }
    private func packDir(_ id: String) -> URL { root.appendingPathComponent(id, isDirectory: true) }
    private func find(_ id: String) -> Pack? { Self.catalog.first { $0.id == id } }

    /// True only when the TinyASR engine library is bundled. Not yet shipped.
    static var engineAvailable: Bool { false }

    func isInstalled(_ pack: Pack) -> Bool {
        pack.files.allSatisfy { file in
            let url = packDir(pack.id).appendingPathComponent(file.name)
            let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value
            return size == file.size
        }
    }

    func list() -> [String: Any] {
        [
            "packs": Self.catalog.map { pack in
                ["id": pack.id, "label": pack.label, "languages": pack.languages,
                 "sizeBytes": pack.total, "installed": isInstalled(pack)] as [String: Any]
            },
            "engineAvailable": Self.engineAvailable,
            "revision": Self.revision,
        ]
    }

    private static var downloading = Set<String>()
    private static let lock = NSLock()

    func download(packId: String, progress: @escaping (Int64, Int64) -> Void,
                  completion: @escaping (Result<Void, Error>) -> Void) {
        guard let pack = find(packId) else {
            completion(.failure(NSError(domain: "VoicePack", code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Unknown voice pack: \(packId)"])))
            return
        }
        Self.lock.lock()
        if Self.downloading.contains(packId) {
            Self.lock.unlock()
            completion(.failure(NSError(domain: "VoicePack", code: 4, userInfo: [
                NSLocalizedDescriptionKey: "This pack is already downloading"])))
            return
        }
        Self.downloading.insert(packId)
        Self.lock.unlock()
        DispatchQueue.global(qos: .utility).async {
            defer {
                Self.lock.lock(); Self.downloading.remove(packId); Self.lock.unlock()
            }
            do {
                try FileManager.default.createDirectory(at: self.packDir(pack.id), withIntermediateDirectories: true)
                var rootURL = self.root
                var values = URLResourceValues(); values.isExcludedFromBackup = true
                try? rootURL.setResourceValues(values)
                var doneBefore: Int64 = 0
                for file in pack.files {
                    let target = self.packDir(pack.id).appendingPathComponent(file.name)
                    if self.isInstalledFile(target, file) { doneBefore += file.size; continue }
                    let part = self.packDir(pack.id).appendingPathComponent(file.name + ".part")
                    let partSize = (try? FileManager.default.attributesOfItem(atPath: part.path)[.size] as? NSNumber)?.int64Value ?? 0
                    if partSize != file.size {
                        try self.downloadFile(url: Self.base + file.name, to: part, expected: file.size) { done in
                            progress(doneBefore + done, pack.total)
                        }
                    }
                    let finalSize = (try? FileManager.default.attributesOfItem(atPath: part.path)[.size] as? NSNumber)?.int64Value ?? 0
                    if finalSize != file.size {
                        throw NSError(domain: "VoicePack", code: 5, userInfo: [
                            NSLocalizedDescriptionKey: "Download incomplete for \(file.name); tap Download to resume"])
                    }
                    guard self.isInstalledFile(part, file) else {
                        try? FileManager.default.removeItem(at: part)
                        throw NSError(domain: "VoicePack", code: 2, userInfo: [
                            NSLocalizedDescriptionKey: "Checksum mismatch for \(file.name); download discarded"])
                    }
                    try? FileManager.default.removeItem(at: target)
                    try FileManager.default.moveItem(at: part, to: target)
                    doneBefore += file.size
                }
                progress(pack.total, pack.total)
                completion(.success(()))
            } catch {
                completion(.failure(error))
            }
        }
    }

    private func isInstalledFile(_ url: URL, _ file: PackFile) -> Bool {
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe),
              Int64(data.count) == file.size else { return false }
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        return digest == file.sha256
    }

    private func downloadFile(url: String, to part: URL, expected: Int64,
                              progress: @escaping (Int64) -> Void) throws {
        guard let remote = URL(string: url) else { throw URLError(.badURL) }
        var have: Int64 = 0
        if let size = (try? FileManager.default.attributesOfItem(atPath: part.path)[.size] as? NSNumber)?.int64Value {
            have = size > expected ? 0 : size
            if size > expected { try? FileManager.default.removeItem(at: part) }
        }
        var request = URLRequest(url: remote)
        if have > 0 { request.setValue("bytes=\(have)-", forHTTPHeaderField: "Range") }
        let delegate = PackDownloadDelegate(part: part, have: have, expected: expected, progress: progress)
        let session = URLSession(configuration: .default, delegate: delegate, delegateQueue: nil)
        let task = session.dataTask(with: request)
        task.resume()
        delegate.semaphore.wait()
        session.finishTasksAndInvalidate()
        if let failure = delegate.failure { throw failure }
    }

    func remove(packId: String) -> Bool {
        guard find(packId) != nil else { return false }
        try? FileManager.default.removeItem(at: packDir(packId))
        return !FileManager.default.fileExists(atPath: packDir(packId).path)
    }
}

/// Streams a pack file to disk chunk by chunk (resumable .part), reporting
/// real progress and refusing bytes beyond the pinned size.
private final class PackDownloadDelegate: NSObject, URLSessionDataDelegate {
    let part: URL; let have: Int64; let expected: Int64
    let progress: (Int64) -> Void
    let semaphore = DispatchSemaphore(value: 0)
    var failure: Error?
    private var handle: FileHandle?
    private var done: Int64
    private var append = false

    init(part: URL, have: Int64, expected: Int64, progress: @escaping (Int64) -> Void) {
        self.part = part; self.have = have; self.expected = expected
        self.progress = progress; self.done = have
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            failure = NSError(domain: "VoicePack", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "Download failed"])
            completionHandler(.cancel); return
        }
        append = have > 0 && http.statusCode == 206
        if !append { done = 0; try? FileManager.default.removeItem(at: part) }
        if !FileManager.default.fileExists(atPath: part.path) {
            FileManager.default.createFile(atPath: part.path, contents: nil)
        }
        handle = try? FileHandle(forWritingTo: part)
        if append { handle?.seekToEndOfFile() }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        done += Int64(data.count)
        if done > expected {
            failure = NSError(domain: "VoicePack", code: 6, userInfo: [
                NSLocalizedDescriptionKey: "Download larger than expected; aborting"])
            dataTask.cancel(); return
        }
        handle?.write(data)
        progress(done)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        try? handle?.close()
        if failure == nil, let error { failure = error }
        semaphore.signal()
    }
}
