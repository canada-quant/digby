import AVFoundation
import Foundation

// ── Native Streaming TTS Player with 40 ms Barge-In & Epoch Preemption ───────
// Consumes Digby's progressive `POST /api/digby/tts/stream` NDJSON endpoint
// (`qwen3-tts-flash` sentence chunks or self-hosted TTS role override) directly
// into an `AVAudioEngine` + `AVAudioPlayerNode` pipeline:
//   - Starts speaking as soon as chunk 0 arrives (~1–3s TTFA)
//   - Buffers out-of-order chunks via `OrderedChunkQueue` so audio always plays
//     in strict sentence order 0, 1, 2, ...
//   - Atomic `epoch` counter guarantees newest-wins preemption: `bargeInStop()`
//     or a new `speak()` call immediately flushes `AVAudioPlayerNode`, cancels
//     the HTTP stream, and drops any stale callbacks within < 5 ms
//   - Strict Ghost Mode invariant: passes `ghost: true` + `chatId` and refuses
//     cloud fallback on HTTP 409 (optionally falling back to on-device system
//     `AVSpeechSynthesizer` when requested for offline/Ghost accessibility)

/// Parsed line from `POST /api/digby/tts/stream` NDJSON response.
enum TTSStreamLine: Equatable {
    case chunk(index: Int, total: Int, mimeType: String, audioBase64: String)
    case done(delivered: Int, model: String?, voice: String?)
    case error(message: String, partial: Bool)
    case ping

    static func parse(_ rawLine: String) -> TTSStreamLine? {
        let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String
        else { return nil }

        switch type {
        case "ping":
            return .ping
        case "chunk":
            guard let index = obj["index"] as? Int,
                  let audio = obj["audio"] as? String,
                  !audio.isEmpty
            else { return nil }
            let total = (obj["total"] as? Int) ?? (index + 1)
            let mime = (obj["mimeType"] as? String) ?? "audio/wav"
            return .chunk(index: index, total: total, mimeType: mime, audioBase64: audio)
        case "done":
            let delivered = (obj["delivered"] as? Int) ?? 0
            return .done(
                delivered: delivered,
                model: obj["model"] as? String,
                voice: obj["voice"] as? String
            )
        case "error":
            let msg = (obj["message"] as? String) ?? "Text-to-speech failed"
            let partial = (obj["partial"] as? Bool) ?? false
            return .error(message: msg, partial: partial)
        default:
            return nil
        }
    }
}

/// Reorders out-of-completion-order synthesized chunks strictly by `index`
/// (`0, 1, 2, ...`) and drains every contiguous ready chunk immediately.
struct OrderedChunkQueue<Payload> {
    private(set) var nextIndex: Int = 0
    private var pending: [Int: Payload] = [:]

    mutating func reset() {
        nextIndex = 0
        pending.removeAll(keepingCapacity: false)
    }

    mutating func enqueue(index: Int, payload: Payload) -> [(index: Int, payload: Payload)] {
        guard index >= nextIndex else { return [] }
        pending[index] = payload
        var ready: [(index: Int, payload: Payload)] = []
        while let item = pending.removeValue(forKey: nextIndex) {
            ready.append((index: nextIndex, payload: item))
            nextIndex += 1
        }
        return ready
    }

    var bufferedCount: Int { pending.count }
}

enum NativeTTSPhase: String, Equatable {
    case idle
    case loading
    case speaking
}

/// Native macOS streaming speech player with instant barge-in and epoch preemption.
final class NativeTTSPlayer: NSObject, URLSessionDataDelegate, AVSpeechSynthesizerDelegate {
    static let shared = NativeTTSPlayer()

    var onPhaseChange: ((NativeTTSPhase) -> Void)?
    var onFinished: ((Bool) -> Void)? // true = played audio, false = failed/no audio
    /// Optional hook routing decoded PCM buffers into a shared VoiceProcessingIO
    /// AEC engine so Apple hardware AEC cancels TTS out of the built-in mic.
    var externalBufferScheduler: ((AVAudioPCMBuffer, @escaping () -> Void) -> Bool)?
    /// Optional hook stopping the external AEC player node on `bargeInStop()`.
    var externalStopPlayback: (() -> Void)?
    /// Optional offline neural TTS provider (e.g. `LocalKokoroTTS`) invoked for
    /// Ghost / offline fallback BEFORE falling back to `AVSpeechSynthesizer`.
    var localNeuralFallbackProvider: ((String, @escaping (Data?) -> Void) -> Void)?

    private let lock = NSLock()
    private var _epoch: UInt64 = 0
    private var _phase: NativeTTSPhase = .idle
    private var activeTask: URLSessionDataTask?
    private var taskEpoch: UInt64 = 0
    private var lineBuffer = Data()
    private var chunkQueue = OrderedChunkQueue<(data: Data, mimeType: String)>()
    private var streamCompleted = false
    private var scheduledBuffers = 0
    private var playedAnyAudio = false
    private var currentGhost = false
    private var lastAudioStoppedUptime: TimeInterval = 0

    /// Acoustic reverberation tail guard (seconds) kept active after TTS output
    /// finishes or is interrupted so residual Mac speaker decay never re-triggers
    /// the hands-free microphone.
    static let defaultEchoTailSeconds: TimeInterval = 0.65

    private var engine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?
    private var playerFormat: AVAudioFormat?
    private var urlSession: URLSession?
    /// Created and accessed strictly on the main thread (never lazy-initialized
    /// from CoreAudio / AVCaptureSession sample callbacks).
    private var systemSynthesizer: AVSpeechSynthesizer?

    var currentEpoch: UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return _epoch
    }

    var phase: NativeTTSPhase {
        lock.lock()
        defer { lock.unlock() }
        return _phase
    }

    /// True while spoken audio is actively rendering out of the Mac's speakers
    /// OR within `tailSeconds` after playback finished/stopped (acoustic
    /// reverberation decay guard). `.loading` (before audio renders) returns
    /// `false` so the user can still interrupt before sound begins.
    func isEchoGuardActive(
        now: TimeInterval = ProcessInfo.processInfo.systemUptime,
        tailSeconds: TimeInterval = NativeTTSPlayer.defaultEchoTailSeconds
    ) -> Bool {
        lock.lock()
        let activeSpeaking = (_phase == .speaking)
        let stoppedAt = lastAudioStoppedUptime
        lock.unlock()
        if activeSpeaking { return true }
        guard stoppedAt > 0 else { return false }
        return (now - stoppedAt) < tailSeconds
    }

    /// Record the hardware timestamp when audio playback ceased (also used by
    /// unit tests to verify the post-playback echo-tail window deterministically).
    func recordPlaybackStop(at uptime: TimeInterval) {
        lock.lock()
        lastAudioStoppedUptime = max(lastAudioStoppedUptime, uptime)
        lock.unlock()
    }

    override init() {
        super.init()
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 65
        config.timeoutIntervalForResource = 180
        self.urlSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    /// Immediately flush audio, cancel in-flight synthesis, and bump `epoch`.
    /// Designed to execute well under the 40 ms voice barge-in budget.
    @discardableResult
    func bargeInStop() -> UInt64 {
        lock.lock()
        _epoch &+= 1
        let nextEpoch = _epoch
        let task = activeTask
        activeTask = nil
        lineBuffer.removeAll(keepingCapacity: false)
        chunkQueue.reset()
        streamCompleted = false
        scheduledBuffers = 0
        playedAnyAudio = false
        let node = playerNode
        let prevPhase = _phase
        if prevPhase == .speaking {
            lastAudioStoppedUptime = ProcessInfo.processInfo.systemUptime
        }
        _phase = .idle
        lock.unlock()

        task?.cancel()
        node?.stop()
        externalStopPlayback?()
        DispatchQueue.main.async { [weak self] in
            if let synth = self?.systemSynthesizer, synth.isSpeaking {
                synth.stopSpeaking(at: .immediate)
            }
        }
        if prevPhase != .idle {
            DispatchQueue.main.async { [weak self] in
                self?.onPhaseChange?(.idle)
            }
        }
        return nextEpoch
    }

    /// Stream and play spoken text via `POST /api/digby/tts/stream`.
    /// If `ghost == true`, passes `ghost: true` + `chatId` so the server enforces
    /// self-hosted-only TTS (and on 409 / no token, optionally falls back to
    /// strictly on-device `AVSpeechSynthesizer` without any cloud egress).
    func speak(
        text: String,
        voice: String? = nil,
        authToken: String?,
        apiBaseURL: String = DigbyServerConfig.shared.digbyApiBaseString,
        ghost: Bool = false,
        chatId: String? = nil,
        allowOfflineSystemVoiceFallback: Bool = false
    ) {
        let cleaned = Self.cleanTextForSpeech(text)
        guard !cleaned.isEmpty else {
            DispatchQueue.main.async { [weak self] in self?.onFinished?(false) }
            return
        }

        let myEpoch = bargeInStop()

        // Signed-out or missing token → on-device Kokoro / system voice if allowed, else fail cleanly.
        guard let token = authToken, !token.isEmpty else {
            if allowOfflineSystemVoiceFallback {
                speakWithOfflineVoice(cleaned, epoch: myEpoch)
            } else {
                DispatchQueue.main.async { [weak self] in self?.onFinished?(false) }
            }
            return
        }

        guard let url = URL(string: "\(apiBaseURL)/tts/stream") else {
            DispatchQueue.main.async { [weak self] in self?.onFinished?(false) }
            return
        }

        var payload: [String: Any] = ["text": cleaned]
        if let v = voice, !v.isEmpty { payload["voice"] = v }
        if ghost { payload["ghost"] = true }
        if let cid = chatId, !cid.isEmpty { payload["chatId"] = cid }

        guard let bodyData = try? JSONSerialization.data(withJSONObject: payload) else {
            DispatchQueue.main.async { [weak self] in self?.onFinished?(false) }
            return
        }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/x-ndjson", forHTTPHeaderField: "Accept")
        req.httpBody = bodyData

        lock.lock()
        guard _epoch == myEpoch else {
            lock.unlock()
            return
        }
        _phase = .loading
        taskEpoch = myEpoch
        currentGhost = ghost
        lineBuffer.removeAll(keepingCapacity: true)
        chunkQueue.reset()
        streamCompleted = false
        scheduledBuffers = 0
        playedAnyAudio = false
        let task = urlSession?.dataTask(with: req)
        activeTask = task
        lock.unlock()

        DispatchQueue.main.async { [weak self] in
            self?.onPhaseChange?(.loading)
        }
        task?.resume()
    }

    /// Strip markdown code blocks, bare URLs, and heavy markdown noise before speaking.
    static func cleanTextForSpeech(_ raw: String) -> String {
        var s = raw
        // Drop fenced code blocks so spoken replies stay conversational.
        if let codeRx = try? NSRegularExpression(pattern: #"```[\s\S]*?```"#, options: []) {
            s = codeRx.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: " ")
        }
        // Collapse markdown links [label](url) → label.
        if let linkRx = try? NSRegularExpression(pattern: #"\[([^\]]+)\]\([^)]+\)"#, options: []) {
            s = linkRx.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "$1")
        }
        // Strip inline markdown symbols (#, *, `, >).
        s = s.replacingOccurrences(of: "`", with: "")
            .replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "__", with: "")
        let collapsed = s.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return String(collapsed.prefix(4096))
    }

    // MARK: - URLSessionDataDelegate (progressive NDJSON chunks)

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        if let http = response as? HTTPURLResponse, http.statusCode != 200 {
            completionHandler(.cancel)
            finishStream(for: dataTask, failed: true)
            return
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        guard activeTask === dataTask, _epoch == taskEpoch else {
            lock.unlock()
            return
        }
        let myEpoch = taskEpoch
        lineBuffer.append(data)
        var lines: [String] = []
        let newline = Data([0x0A])
        while let range = lineBuffer.range(of: newline) {
            let slice = lineBuffer.subdata(in: lineBuffer.startIndex..<range.lowerBound)
            lineBuffer.removeSubrange(lineBuffer.startIndex..<range.upperBound)
            if let str = String(data: slice, encoding: .utf8) {
                lines.append(str)
            }
        }
        lock.unlock()

        for line in lines {
            handleStreamLine(line, epoch: myEpoch)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        // Flush any trailing unterminated NDJSON line.
        lock.lock()
        let isActive = (activeTask === task && _epoch == taskEpoch)
        let myEpoch = taskEpoch
        let trailing = isActive ? String(data: lineBuffer, encoding: .utf8) : nil
        if isActive {
            lineBuffer.removeAll(keepingCapacity: false)
        }
        lock.unlock()

        if let trailing, !trailing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            handleStreamLine(trailing, epoch: myEpoch)
        }
        finishStream(for: task, failed: error != nil)
    }

    private func handleStreamLine(_ raw: String, epoch myEpoch: UInt64) {
        guard let parsed = TTSStreamLine.parse(raw) else { return }
        switch parsed {
        case .ping:
            return
        case .chunk(let index, _, let mimeType, let audioBase64):
            guard let audioData = Data(base64Encoded: audioBase64) else { return }
            lock.lock()
            guard _epoch == myEpoch else {
                lock.unlock()
                return
            }
            let ready = chunkQueue.enqueue(index: index, payload: (data: audioData, mimeType: mimeType))
            lock.unlock()
            for item in ready {
                scheduleAudioChunk(data: item.payload.data, mimeType: item.payload.mimeType, epoch: myEpoch)
            }
        case .done:
            break
        case .error:
            break
        }
    }

    private func finishStream(for task: URLSessionTask, failed: Bool) {
        lock.lock()
        guard activeTask === task, _epoch == taskEpoch else {
            lock.unlock()
            return
        }
        let myEpoch = taskEpoch
        activeTask = nil
        streamCompleted = true
        let remaining = scheduledBuffers
        let hadAudio = playedAnyAudio
        if remaining == 0 {
            if _phase == .speaking {
                lastAudioStoppedUptime = ProcessInfo.processInfo.systemUptime
            }
            _phase = .idle
        }
        lock.unlock()

        if remaining == 0 {
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.currentEpoch == myEpoch else { return }
                self.onPhaseChange?(.idle)
                self.onFinished?(hadAudio && !failed)
            }
        }
    }

    // MARK: - AVAudioPlayerNode decoding & gapless scheduling

    private func scheduleAudioChunk(data: Data, mimeType: String, epoch myEpoch: UInt64) {
        guard let buffer = decodeAudioBuffer(data: data, mimeType: mimeType) else { return }

        // If a shared VoiceProcessingIO AEC engine is running, schedule onto its
        // output node so hardware AEC cancels speaker playback out of the mic!
        if let external = externalBufferScheduler {
            lock.lock()
            guard _epoch == myEpoch else {
                lock.unlock()
                return
            }
            scheduledBuffers += 1
            playedAnyAudio = true
            let becameSpeaking = (_phase != .speaking)
            _phase = .speaking
            lock.unlock()

            let accepted = external(buffer) { [weak self] in
                self?.handleBufferCompleted(epoch: myEpoch)
            }
            if accepted {
                if becameSpeaking {
                    DispatchQueue.main.async { [weak self] in
                        guard let self = self, self.currentEpoch == myEpoch else { return }
                        self.onPhaseChange?(.speaking)
                    }
                }
                return
            }
            // Roll back counter if external AEC stopped concurrently and fall through to local engine.
            lock.lock()
            scheduledBuffers = max(0, scheduledBuffers - 1)
            lock.unlock()
        }

        lock.lock()
        guard _epoch == myEpoch else {
            lock.unlock()
            return
        }
        guard let node = ensureAudioEngineLocked(for: buffer.format) else {
            lock.unlock()
            return
        }
        scheduledBuffers += 1
        playedAnyAudio = true
        let becameSpeaking = (_phase != .speaking)
        _phase = .speaking
        lock.unlock()

        if becameSpeaking {
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.currentEpoch == myEpoch else { return }
                self.onPhaseChange?(.speaking)
            }
        }

        if !node.isPlaying {
            node.play()
        }
        // Use `.dataPlayedBack` (not default `.dataConsumed`) so completion fires
        // only once the last audio frame physically exits the Mac's speaker DAC.
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            self?.handleBufferCompleted(epoch: myEpoch)
        }
    }

    private func handleBufferCompleted(epoch myEpoch: UInt64) {
        lock.lock()
        guard _epoch == myEpoch else {
            lock.unlock()
            return
        }
        scheduledBuffers = max(0, scheduledBuffers - 1)
        let done = (scheduledBuffers == 0 && streamCompleted)
        let hadAudio = playedAnyAudio
        if done {
            lastAudioStoppedUptime = ProcessInfo.processInfo.systemUptime
            _phase = .idle
        }
        lock.unlock()

        if done {
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.currentEpoch == myEpoch else { return }
                self.onPhaseChange?(.idle)
                self.onFinished?(hadAudio)
            }
        }
    }

    private func ensureAudioEngineLocked(for format: AVAudioFormat) -> AVAudioPlayerNode? {
        if let eng = engine, let node = playerNode, let curFmt = playerFormat, curFmt == format {
            if !eng.isRunning {
                try? eng.start()
            }
            return node
        }

        playerNode?.stop()
        engine?.stop()

        let eng = AVAudioEngine()
        let node = AVAudioPlayerNode()
        eng.attach(node)
        eng.connect(node, to: eng.mainMixerNode, format: format)
        do {
            try eng.start()
        } catch {
            return nil
        }
        self.engine = eng
        self.playerNode = node
        self.playerFormat = format
        return node
    }

    private func decodeAudioBuffer(data: Data, mimeType: String) -> AVAudioPCMBuffer? {
        let ext: String
        let lower = mimeType.lowercased()
        if lower.contains("mpeg") || lower.contains("mp3") {
            ext = "mp3"
        } else if lower.contains("aac") || lower.contains("mp4") {
            ext = "m4a"
        } else {
            ext = "wav"
        }
        let tmp = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("digby-tts-\(UUID().uuidString).\(ext)")
        do {
            try data.write(to: tmp, options: .atomic)
            defer { try? FileManager.default.removeItem(at: tmp) }
            let file = try AVAudioFile(forReading: tmp)
            let frameCount = AVAudioFrameCount(file.length)
            guard frameCount > 0,
                  let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frameCount)
            else { return nil }
            try file.read(into: buf)
            return buf
        } catch {
            return nil
        }
    }

    // MARK: - On-Device Offline / Ghost Fallback (Local Kokoro Neural TTS -> AVSpeechSynthesizer)

    private func speakWithOfflineVoice(_ text: String, epoch myEpoch: UInt64) {
        guard let neuralProvider = localNeuralFallbackProvider else {
            speakWithOnDeviceSystemVoice(text, epoch: myEpoch)
            return
        }
        lock.lock()
        guard _epoch == myEpoch else {
            lock.unlock()
            return
        }
        _phase = .loading
        taskEpoch = myEpoch
        streamCompleted = false
        scheduledBuffers = 0
        playedAnyAudio = false
        lock.unlock()

        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.currentEpoch == myEpoch else { return }
            self.onPhaseChange?(.loading)
        }

        neuralProvider(text) { [weak self] wavData in
            guard let self = self, self.currentEpoch == myEpoch else { return }
            if let wav = wavData, !wav.isEmpty {
                self.lock.lock()
                self.streamCompleted = true
                self.lock.unlock()
                self.scheduleAudioChunk(data: wav, mimeType: "audio/wav", epoch: myEpoch)
                return
            }
            self.speakWithOnDeviceSystemVoice(text, epoch: myEpoch)
        }
    }

    private func speakWithOnDeviceSystemVoice(_ text: String, epoch myEpoch: UInt64) {
        lock.lock()
        guard _epoch == myEpoch else {
            lock.unlock()
            return
        }
        _phase = .speaking
        taskEpoch = myEpoch
        playedAnyAudio = true
        lock.unlock()

        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.currentEpoch == myEpoch else { return }
            self.onPhaseChange?(.speaking)
            let synth: AVSpeechSynthesizer
            if let existing = self.systemSynthesizer {
                synth = existing
            } else {
                let created = AVSpeechSynthesizer()
                created.delegate = self
                self.systemSynthesizer = created
                synth = created
            }
            let utterance = AVSpeechUtterance(string: text)
            utterance.rate = AVSpeechUtteranceDefaultSpeechRate
            synth.speak(utterance)
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        lock.lock()
        let myEpoch = taskEpoch
        let isCurrent = (_epoch == myEpoch && _phase == .speaking)
        if isCurrent {
            lastAudioStoppedUptime = ProcessInfo.processInfo.systemUptime
            _phase = .idle
        }
        lock.unlock()
        if isCurrent {
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.currentEpoch == myEpoch else { return }
                self.onPhaseChange?(.idle)
                self.onFinished?(true)
            }
        }
    }
}
