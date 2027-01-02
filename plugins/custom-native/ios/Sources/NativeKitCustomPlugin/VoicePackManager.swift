import Foundation
import CryptoKit
import Compression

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
    private static func pack(_ id: String, _ label: String, _ languages: [String], _ size: Int64, _ sha256: String) -> Pack {
        Pack(id: id, label: label, languages: languages, files: [PackFile(name: "\(id).tzf.gz", size: size, sha256: sha256), vad])
    }

    /// All 38 packs in the pinned TinyASR revision (mirrors bridge/voice-packs.ts).
    static let catalog: [Pack] = [
        pack("bn", "বাংলা (Bengali)", ["bn", "bn-BD", "bn-IN"], 35834382, "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791"),
        pack("en-es-it-pt", "English · Spanish · Italian · Portuguese", ["en", "en-US", "en-GB", "es", "it", "pt"], 32201841, "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20"),
        pack("am", "Amharic", ["am"], 36730123, "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827"),
        pack("ar", "Arabic", ["ar"], 31288180, "ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3"),
        pack("be", "Belarusian", ["be"], 36771925, "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744"),
        pack("bg-sr-hr-bs-sl-mk", "Bulgarian · Serbian · Croatian · Bosnian · Slovenian · Macedonian", ["bg", "sr", "hr", "bs", "sl", "mk"], 36792910, "5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189"),
        pack("el", "Greek", ["el"], 35845004, "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361"),
        pack("en-fa", "English · Persian", ["en", "fa"], 30111631, "026ec5da9f9eede7619f2c18e1fe2766a389dd6368f998572d2edc7cb9e36411"),
        pack("en-km", "English · Khmer", ["en", "km"], 30127841, "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590"),
        pack("en-ru-uk", "English · Russian · Ukrainian", ["en", "ru", "uk"], 33400935, "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53"),
        pack("fa", "Persian", ["fa"], 35815690, "88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f"),
        pack("fr-de", "French · German", ["fr", "de"], 32274593, "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226"),
        pack("gu-bn-pa-si-or-as", "Gujarati · Bengali · Punjabi · Sinhala · Odia · Assamese", ["gu", "bn", "pa", "si", "or", "as"], 38290793, "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d"),
        pack("he", "Hebrew", ["he"], 37799563, "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365"),
        pack("hi-mr-ur", "Hindi · Marathi · Urdu", ["hi", "mr", "ur"], 31845582, "e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed"),
        pack("hu-fi-et", "Hungarian · Finnish · Estonian", ["hu", "fi", "et"], 37774766, "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353"),
        pack("id-ms", "Indonesian · Malay", ["id", "ms"], 31307736, "5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac"),
        pack("ja", "Japanese", ["ja"], 38764152, "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7"),
        pack("ka-hy", "Georgian · Armenian", ["ka", "hy"], 36813389, "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b"),
        pack("kk-ky", "Kazakh · Kyrgyz", ["kk", "ky"], 37766858, "9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12"),
        pack("ko", "Korean", ["ko"], 37771646, "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0"),
        pack("ku", "Kurdish", ["ku"], 36787158, "142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8"),
        pack("lt-lv", "Lithuanian · Latvian", ["lt", "lv"], 36807639, "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991"),
        pack("mn", "Mongolian", ["mn"], 36715471, "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295"),
        pack("my", "Burmese", ["my"], 35838550, "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce"),
        pack("nl-sv-no-da-is-af", "Dutch · Swedish · Norwegian · Danish · Icelandic · Afrikaans", ["nl", "sv", "no", "da", "is", "af"], 38278216, "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234"),
        pack("pl-cs-sk", "Polish · Czech · Slovak", ["pl", "cs", "sk"], 31813763, "66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd"),
        pack("ro-sq", "Romanian · Albanian", ["ro", "sq"], 36809390, "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91"),
        pack("ta-te-kn-ml", "Tamil · Telugu · Kannada · Malayalam", ["ta", "te", "kn", "ml"], 38749394, "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853"),
        pack("tg", "Tajik", ["tg"], 36742394, "362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69"),
        pack("th-lo", "Thai · Lao", ["th", "lo"], 36804870, "0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8"),
        pack("tk", "Turkmen", ["tk"], 36778359, "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967"),
        pack("tr-az", "Turkish · Azerbaijani", ["tr", "az"], 31313496, "8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78"),
        pack("tt-ba", "Tatar · Bashkir", ["tt", "ba"], 37754681, "3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052"),
        pack("uz", "Uzbek", ["uz"], 34192838, "28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546"),
        pack("vi", "Vietnamese", ["vi"], 36794068, "57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe"),
        pack("yue", "Cantonese", ["yue"], 39728127, "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e"),
        pack("zh", "Chinese", ["zh"], 37248428, "533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59"),
    ]

    private var root: URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return support.appendingPathComponent("voice-packs", isDirectory: true)
    }
    private func packDir(_ id: String) -> URL { root.appendingPathComponent(id, isDirectory: true) }
    private func find(_ id: String) -> Pack? { Self.catalog.first { $0.id == id } }

    /// True only when the TinyASR engine library is bundled and loadable.
    static var engineAvailable: Bool { VoiceEngineSession.engineAvailable }

    /// Unpacked model + VAD paths for the engine, gunzipping the verified
    /// downloads on first use (tmp file + rename).
    func ensureUnpacked(packId: String) throws -> (model: String, vad: String) {
        guard let pack = find(packId) else {
            throw NSError(domain: "VoicePack", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Unknown voice pack: \(packId)"])
        }
        guard isInstalled(pack) else {
            throw NSError(domain: "VoicePack", code: 7, userInfo: [
                NSLocalizedDescriptionKey: "Voice pack is not downloaded: \(packId)"])
        }
        var paths: [String] = []
        for file in pack.files {
            let plainName = file.name.hasSuffix(".gz") ? String(file.name.dropLast(3)) : file.name
            let plain = packDir(pack.id).appendingPathComponent(plainName)
            let size = (try? FileManager.default.attributesOfItem(atPath: plain.path)[.size] as? NSNumber)?.int64Value ?? 0
            if size == 0 {
                let gz = try Data(contentsOf: packDir(pack.id).appendingPathComponent(file.name),
                                  options: .mappedIfSafe)
                let raw = try Self.gunzip(gz)
                let tmp = packDir(pack.id).appendingPathComponent(plainName + ".tmp")
                try raw.write(to: tmp, options: .atomic)
                try? FileManager.default.removeItem(at: plain)
                try FileManager.default.moveItem(at: tmp, to: plain)
            }
            paths.append(plain.path)
        }
        return (paths[0], paths[1])
    }

    /// gzip -> raw bytes (header parse + raw deflate via Compression).
    static func gunzip(_ data: Data) throws -> Data {
        let bytes = [UInt8](data)
        guard bytes.count > 18, bytes[0] == 0x1f, bytes[1] == 0x8b, bytes[2] == 8 else {
            throw NSError(domain: "VoicePack", code: 8, userInfo: [
                NSLocalizedDescriptionKey: "Pack file is not gzip"])
        }
        var offset = 10
        let flags = bytes[3]
        if flags & 0x04 != 0 { // FEXTRA
            let xlen = Int(bytes[offset]) | (Int(bytes[offset + 1]) << 8)
            offset += 2 + xlen
        }
        if flags & 0x08 != 0 { while offset < bytes.count && bytes[offset] != 0 { offset += 1 }; offset += 1 }
        if flags & 0x10 != 0 { while offset < bytes.count && bytes[offset] != 0 { offset += 1 }; offset += 1 }
        if flags & 0x02 != 0 { offset += 2 }
        guard offset < bytes.count - 8 else {
            throw NSError(domain: "VoicePack", code: 8, userInfo: [
                NSLocalizedDescriptionKey: "Pack file is truncated"])
        }
        let deflate = data.subdata(in: offset..<(data.count - 8))
        var stream = compression_stream(dst_ptr: UnsafeMutablePointer<UInt8>(bitPattern: 1)!,
                                        dst_size: 0, src_ptr: UnsafeMutablePointer<UInt8>(bitPattern: 1)!,
                                        src_size: 0, state: nil)
        guard compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else {
            throw NSError(domain: "VoicePack", code: 8, userInfo: [
                NSLocalizedDescriptionKey: "Cannot start unpack"])
        }
        defer { compression_stream_destroy(&stream) }
        var out = Data()
        let chunk = 1 << 20
        var dst = [UInt8](repeating: 0, count: chunk)
        return try deflate.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Data in
            stream.src_ptr = UnsafeMutablePointer<UInt8>(mutating: raw.baseAddress!.assumingMemoryBound(to: UInt8.self))
            stream.src_size = deflate.count
            while true {
                let status = dst.withUnsafeMutableBufferPointer { buf -> compression_status in
                    stream.dst_ptr = buf.baseAddress!
                    stream.dst_size = chunk
                    return compression_stream_process(&stream, 0)
                }
                let produced = chunk - stream.dst_size
                out.append(dst, count: produced)
                if status == COMPRESSION_STATUS_END { break }
                guard status == COMPRESSION_STATUS_OK else {
                    throw NSError(domain: "VoicePack", code: 8, userInfo: [
                        NSLocalizedDescriptionKey: "Unpack failed"])
                }
            }
            return out
        }
    }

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
