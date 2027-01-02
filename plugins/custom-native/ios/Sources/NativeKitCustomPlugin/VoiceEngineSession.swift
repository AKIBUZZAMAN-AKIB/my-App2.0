import Foundation
import AVFoundation
#if canImport(TinyASR)
import TinyASR
#endif

/// One offline TinyASR recognition session on iOS: AVAudioEngine tap
/// (converted to 16 kHz mono float) feeds the engine on a serial queue;
/// commit/partial events become interim and final text. Exactly one
/// session runs at a time; a second start fails BUSY so the caller falls
/// back to the system recognizer. The microphone is released on every
/// exit path. Without the TinyASR xcframework (built by the
/// tinyasr-engine workflow) engineAvailable is honestly false.
final class VoiceEngineSession {
    struct Event {
        let type: String
        var text: String?
        var code: String?
        var error: String?
    }

    static var engineAvailable: Bool {
        #if canImport(TinyASR)
        return tinyasr_version() > 0
        #else
        return false
        #endif
    }

    private static let busyLock = NSLock()
    private static var busy = false
    #if canImport(TinyASR)
    private static var loadedModels: OpaquePointer?
    private static var loadedPackId: String?
    private static var unloadAfterSession = false
    #endif

    private let packs: VoicePackManager
    private let packId: String
    private let language: String
    private let onEvent: (Event) -> Void
    private let queue = DispatchQueue(label: "dev.nativekit.tinyasr", qos: .userInitiated)
    private var audioEngine: AVAudioEngine?
    private var stopRequested = false
    private var abortRequested = false
    private var committed = ""
    private var gain: Float = 1.0
    #if canImport(TinyASR)
    private var session: OpaquePointer?
    #endif

    init(packs: VoicePackManager, packId: String, language: String, onEvent: @escaping (Event) -> Void) {
        self.packs = packs
        self.packId = packId
        self.language = language
        self.onEvent = onEvent
    }

    /// False when another session is running (caller falls back).
    func start() -> Bool {
        Self.busyLock.lock()
        if Self.busy { Self.busyLock.unlock(); return false }
        Self.busy = true
        Self.busyLock.unlock()
        queue.async { self.run() }
        return true
    }

    func stop() {
        queue.async {
            self.stopRequested = true
            self.stopAudio()
        }
    }

    func abort() {
        queue.async {
            self.abortRequested = true
            self.stopRequested = true
            self.stopAudio()
        }
    }

    static func unloadIfLoaded(packId: String) {
        #if canImport(TinyASR)
        busyLock.lock()
        defer { busyLock.unlock() }
        if packId == loadedPackId {
            if busy {
                unloadAfterSession = true
            } else if let models = loadedModels {
                tinyasr_free(models)
                loadedModels = nil
                loadedPackId = nil
            }
        }
        #endif
    }

    private func stopAudio() {
        audioEngine?.inputNode.removeTap(onBus: 0)
        audioEngine?.stop()
        audioEngine = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func finishSession() {
        stopAudio()
        #if canImport(TinyASR)
        if let session {
            if !abortRequested {
                if let events = tinyasr_session_finish(session) {
                    applyEvents(String(cString: events), finishing: true)
                }
            }
            tinyasr_session_free(session)
            self.session = nil
        }
        #endif
        Self.busyLock.lock()
        #if canImport(TinyASR)
        if Self.unloadAfterSession, let models = Self.loadedModels {
            tinyasr_free(models)
            Self.loadedModels = nil
            Self.loadedPackId = nil
            Self.unloadAfterSession = false
        }
        #endif
        Self.busy = false
        Self.busyLock.unlock()
        onEvent(Event(type: "end"))
    }

    private func run() {
        #if canImport(TinyASR)
        let audioSession = AVAudioSession.sharedInstance()
        audioSession.requestRecordPermission { [weak self] granted in
            guard let self else { return }
            self.queue.async {
                if !granted {
                    self.onEvent(Event(type: "error", code: "permission-denied",
                                       error: "Microphone permission was denied"))
                    self.finishSession()
                    return
                }
                self.begin()
            }
        }
        #else
        onEvent(Event(type: "error", code: "ENGINE_UNAVAILABLE",
                      error: "TinyASR engine is not in this build"))
        finishSession()
        #endif
    }

    #if canImport(TinyASR)
    private func loadModels() throws -> OpaquePointer {
        Self.busyLock.lock()
        defer { Self.busyLock.unlock() }
        if let models = Self.loadedModels, Self.loadedPackId == packId { return models }
        let paths = try packs.ensureUnpacked(packId: packId)
        var err = [CChar](repeating: 0, count: 512)
        guard let models = tinyasr_load_file(paths.model, paths.vad, &err, err.count) else {
            throw NSError(domain: "VoiceEngine", code: 1, userInfo: [
                NSLocalizedDescriptionKey: String(cString: err)])
        }
        tinyasr_set_threads(models, 4)
        if let old = Self.loadedModels { tinyasr_free(old) }
        Self.loadedModels = models
        Self.loadedPackId = packId
        Self.unloadAfterSession = false
        return models
    }

    private func begin() {
        do {
            let models = try loadModels()
            var err = [CChar](repeating: 0, count: 512)
            guard let session = tinyasr_session_new(models, language, nil, 0, 0, &err, err.count) else {
                onEvent(Event(type: "error", code: "ENGINE_ERROR",
                              error: String(cString: err)))
                finishSession()
                return
            }
            self.session = session

            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.record, mode: .measurement, options: .duckOthers)
            try audioSession.setActive(true)
            let engine = AVAudioEngine()
            audioEngine = engine
            let input = engine.inputNode
            let inputFormat = input.outputFormat(forBus: 0)
            guard let targetFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32,
                                                   sampleRate: 16000, channels: 1, interleaved: false),
                  let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
                onEvent(Event(type: "error", code: "AUDIO_ERROR", error: "Microphone format unsupported"))
                finishSession()
                return
            }
            var pending: [Float] = []
            input.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { [weak self] buffer, _ in
                guard let self else { return }
                let ratio = 16000.0 / inputFormat.sampleRate
                let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
                guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }
                var fed = false
                var convError: NSError?
                converter.convert(to: converted, error: &convError) { _, status in
                    if fed { status.pointee = .noDataNow; return nil }
                    fed = true
                    status.pointee = .haveData
                    return buffer
                }
                guard convError == nil, let channel = converted.floatChannelData?[0] else { return }
                var samples = Array(UnsafeBufferPointer(start: channel, count: Int(converted.frameLength)))
                // .measurement mode is raw with no AGC; the model's log-mel
                // features are level-sensitive, so lift quiet speech gently
                // toward a healthy RMS with soft limiting (never pump silence).
                let rms = sqrt(samples.reduce(0) { $0 + $1 * $1 } / Float(max(1, samples.count)))
                if rms > 0.003 {
                    let target = min(8.0, max(0.5, 0.08 / rms))
                    self.gain += (target - self.gain) * 0.08
                }
                let g = self.gain
                samples = samples.map { let v = $0 * g; return v / (1 + abs(v) * 0.25) }
                self.queue.async {
                    if self.stopRequested { return }
                    pending.append(contentsOf: samples)
                    while pending.count >= 1600 {
                        let chunk = Array(pending.prefix(1600))
                        pending.removeFirst(1600)
                        if let events = chunk.withUnsafeBufferPointer({
                            tinyasr_session_push(session, $0.baseAddress, $0.count)
                        }) {
                            self.applyEvents(String(cString: events), finishing: false)
                        }
                    }
                }
            }
            engine.prepare()
            try engine.start()
            onEvent(Event(type: "start"))
            // Wait until stop/abort flips the flag (checked on this queue).
            func waitForStop() {
                queue.asyncAfter(deadline: .now() + 0.1) { [weak self] in
                    guard let self else { return }
                    if self.stopRequested { self.finishSession() } else { waitForStop() }
                }
            }
            waitForStop()
        } catch {
            onEvent(Event(type: "error", code: "ENGINE_ERROR", error: error.localizedDescription))
            finishSession()
        }
    }

    private func applyEvents(_ json: String, finishing: Bool) {
        guard let data = json.data(using: .utf8),
              let events = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return }
        var partial: String?
        for event in events {
            switch event["type"] as? String {
            case "commit":
                let words = Self.joinWords(event["words"] as? [[String: Any]])
                if !words.isEmpty {
                    committed = committed.isEmpty ? words : committed + " " + words
                    onEvent(Event(type: "final", text: words))
                }
                partial = nil
            case "replace":
                let words = Self.joinWords(event["words"] as? [[String: Any]])
                committed = words
                if !words.isEmpty { onEvent(Event(type: "replace", text: words)) }
                partial = nil
            case "partial":
                let open = Self.joinWords(event["open"] as? [[String: Any]])
                let tail = Self.joinWords(event["tail"] as? [[String: Any]])
                partial = [open, tail].filter { !$0.isEmpty }.joined(separator: " ")
            default:
                break
            }
        }
        // Partial is the current utterance only, never committed words:
        // including them made the composer repeat every committed word.
        if let partial, !partial.isEmpty, !finishing {
            onEvent(Event(type: "partial", text: partial))
        }
    }

    private static func joinWords(_ words: [[String: Any]]?) -> String {
        guard let words else { return "" }
        var out = ""
        for word in words {
            guard let text = word["text"] as? String, !text.isEmpty else { continue }
            if !out.isEmpty && (word["join"] as? Bool) != true { out += " " }
            out += text
        }
        return out
    }
    #endif
}
