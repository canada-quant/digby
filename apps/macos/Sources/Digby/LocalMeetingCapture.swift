import AVFoundation
import Cocoa
import CoreMedia
import Foundation
import ScreenCaptureKit
import WebKit

// ── Phase 3C (G16): Bot-Free Local Meeting Capture Controller ──────────────────
// Captures macOS system audio via ScreenCaptureKit (`SCStream` with an explicit
// audio-only `SCStreamConfiguration` + clean permission-denial handling) paired
// with microphone audio from `AudioCaptureSession`. Transcribes rolling 8–12s
// audio windows locally on-device using the bundled `TranscribeEngine`
// (`transcribe.cpp`), batches lines to:
//   POST /api/digby/meetings/local/:id/lines
// surfaces returned Commitment Whispers to the web UI via the WKWebView JS
// bridge (`digby:local-meeting-whispers` + `digby:local-meeting-state`), and
// calls POST /api/digby/meetings/local/:id/finish cleanly on Stop.
//
// Zero guest browser bot; zero raw audio leaves the Mac.

@available(macOS 13.0, *)
final class LocalMeetingCaptureController: NSObject, SCStreamOutput, SCStreamDelegate {
    private static var defaultApiBase: String { DigbyServerConfig.shared.apiBaseString }
    private static let defaultWindowSeconds: TimeInterval = 10.0
    private static let minWindowSeconds: TimeInterval = 8.0
    private static let maxWindowSeconds: TimeInterval = 12.0
    private static let minSpeechSamples = 8_000          // 0.5 s at 16 kHz
    private static let speechRmsThreshold: Float = 0.003
    private static let maxSystemBufferSamples = 16_000 * 120 // 2 min ring cap
    private static let maxLinesPerBatch = 100

    private weak var webView: WKWebView?
    var authTokenProvider: ((@escaping (String?) -> Void) -> Void)?
    var onStatusChange: ((String) -> Void)?

    private let systemAudioQueue = DispatchQueue(label: "ai.digby.local-meeting.system-audio", qos: .userInteractive)
    private let workQueue = DispatchQueue(label: "ai.digby.local-meeting.pipeline", qos: .userInitiated)
    private let sysLock = NSLock()
    private var systemSamples: [Float] = []

    private let micCapture = AudioCaptureSession()
    private var scStream: SCStream?
    private var windowTimer: Timer?
    private var activityToken: NSObjectProtocol?

    private let stateLock = NSLock()
    private var capturing = false
    private var stopping = false
    private var windowInFlight = false
    private var meetingId: String?
    private var agentId: String?
    private var chatId: String?
    private var meetingTitle: String = ""
    private var apiBase: String = LocalMeetingCaptureController.defaultApiBase
    private var bearerToken: String?
    private var micSpeaker: String = "You"
    private var systemSpeaker: String = "Remote"
    private var windowSeconds: TimeInterval = LocalMeetingCaptureController.defaultWindowSeconds
    private var activeModelURL: URL?
    private var activeModelSpec: ASRModelSpec = ASRModelSpec.find("parakeet_unified_en")
    private var pendingLines: [[String: Any]] = []
    private var totalTranscriptLines: Int = 0
    private var lastWhisperSignature: String = ""
    private var micCaptureActive = false

    private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    var isCapturing: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return capturing
    }

    init(webView: WKWebView) {
        self.webView = webView
        super.init()
    }

    // MARK: - Public Bridge API

    func start(options: [String: Any]) {
        stateLock.lock()
        if capturing || stopping {
            let currentId = meetingId
            let currentTitle = meetingTitle
            stateLock.unlock()
            emitState(
                state: stopping ? "stopping" : "capturing",
                extra: [
                    "meetingId": currentId ?? "",
                    "title": currentTitle,
                    "transcriptLineCount": totalTranscriptLines,
                ]
            )
            return
        }
        stateLock.unlock()

        let settings = VoiceSettingsStore.shared.settings
        guard TranscribeEngine.shared.isLibraryAvailable else {
            emitError("Local transcription runtime (libtranscribe.dylib) is unavailable in this build.")
            return
        }
        guard let resolved = resolveLocalModel(settings: settings) else {
            emitError("No local speech model is downloaded yet. Open Voice → Dictation Settings to download a model first.")
            return
        }

        let requestedApiBase = sanitizeApiBase(options["apiBase"] as? String)
        let requestedTitle = ((options["title"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let requestedChatId = (options["chatId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let requestedAgentId = (options["agentId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let requestedParticipants = options["participants"]
        let requestedWindow = (options["windowSeconds"] as? Double) ?? Self.defaultWindowSeconds
        let clampedWindow = min(Self.maxWindowSeconds, max(Self.minWindowSeconds, requestedWindow))
        let requestedMicSpeaker = ((options["micSpeaker"] as? String) ?? "You").trimmingCharacters(in: .whitespacesAndNewlines)
        let requestedSystemSpeaker = ((options["systemSpeaker"] as? String) ?? "Remote").trimmingCharacters(in: .whitespacesAndNewlines)
        let openSettingsIfDenied = (options["openSettingsIfDenied"] as? Bool) ?? false

        emitState(state: "starting", extra: ["title": requestedTitle])
        onStatusChange?("Starting local meeting capture…")

        fetchToken { [weak self] token in
            guard let self = self else { return }
            guard let token = token, !token.isEmpty else {
                self.emitError("Sign in to Digby before starting local meeting capture.")
                return
            }

            self.requestMicrophoneAccess { micGranted in
                self.checkAndPrepareSystemAudio(openSettingsIfDenied: openSettingsIfDenied) { scResult in
                    switch scResult {
                    case .failure(let permErr):
                        self.emitPermissionDenied(
                            permission: permErr.permission,
                            message: permErr.message,
                            settingsPane: permErr.settingsPane
                        )
                    case .success(let display):
                        var startPayload: [String: Any] = [:]
                        if !requestedTitle.isEmpty { startPayload["title"] = requestedTitle }
                        if let cid = requestedChatId, !cid.isEmpty { startPayload["chatId"] = cid }
                        if let aid = requestedAgentId, !aid.isEmpty { startPayload["agentId"] = aid }
                        if let parts = requestedParticipants as? [Any], !parts.isEmpty {
                            startPayload["participants"] = parts
                        }

                        self.postJSON(
                            urlString: "\(requestedApiBase)/digby/meetings/local/start",
                            token: token,
                            body: startPayload
                        ) { apiResult in
                            switch apiResult {
                            case .failure(let err):
                                self.emitError("Couldn't start local meeting session: \(err.localizedDescription)")
                            case .success(let json):
                                guard let data = json["data"] as? [String: Any],
                                      let newMeetingId = data["id"] as? String, !newMeetingId.isEmpty else {
                                    let msg = (json["error"] as? String) ?? "Unexpected server response starting local meeting."
                                    self.emitError(msg)
                                    return
                                }

                                let newAgentId = (data["agentId"] as? String) ?? ""
                                let newChatId = (data["chatId"] as? String) ?? ""
                                let finalTitle = (data["title"] as? String) ?? requestedTitle
                                let initialWhispers = (data["whispers"] as? [[String: Any]]) ?? []

                                self.beginAudioPipelines(
                                    display: display,
                                    micGranted: micGranted,
                                    meetingId: newMeetingId,
                                    agentId: newAgentId,
                                    chatId: newChatId,
                                    title: finalTitle,
                                    apiBase: requestedApiBase,
                                    token: token,
                                    modelURL: resolved.url,
                                    modelSpec: resolved.spec,
                                    windowSeconds: clampedWindow,
                                    micSpeaker: requestedMicSpeaker.isEmpty ? "You" : requestedMicSpeaker,
                                    systemSpeaker: requestedSystemSpeaker.isEmpty ? "Remote" : requestedSystemSpeaker,
                                    initialWhispers: initialWhispers
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    func stop(completion: (() -> Void)? = nil) {
        stateLock.lock()
        guard capturing, !stopping else {
            stateLock.unlock()
            emitState(state: "idle", extra: [:])
            completion?()
            return
        }
        stopping = true
        capturing = false
        let currentMeetingId = meetingId
        let currentApiBase = apiBase
        let currentToken = bearerToken
        let currentModelURL = activeModelURL
        let currentModelSpec = activeModelSpec
        let currentMicSpeaker = micSpeaker
        let currentSystemSpeaker = systemSpeaker
        let wasMicActive = micCaptureActive
        micCaptureActive = false
        stateLock.unlock()

        emitState(state: "stopping", extra: ["meetingId": currentMeetingId ?? ""])
        onStatusChange?("Finishing local meeting notes…")

        DispatchQueue.main.async { [weak self] in
            self?.windowTimer?.invalidate()
            self?.windowTimer = nil
        }

        let tailMic: [Float] = wasMicActive ? micCapture.stop() : []
        let streamToStop = scStream
        scStream = nil

        let finishPipeline = { [weak self] in
            guard let self = self else { completion?(); return }
            let tailSys = self.drainSystemSamples()

            if let token = self.activityToken {
                ProcessInfo.processInfo.endActivity(token)
                self.activityToken = nil
            }

            self.workQueue.async {
                let finishGroup = DispatchGroup()
                var tailLines: [[String: Any]] = []
                let tailLock = NSLock()
                let settings = VoiceSettingsStore.shared.settings

                if let modelURL = currentModelURL {
                    if Self.hasSpeech(tailMic) {
                        finishGroup.enter()
                        self.transcribeChunk(
                            samples: tailMic,
                            speaker: currentMicSpeaker,
                            modelURL: modelURL,
                            spec: currentModelSpec,
                            settings: settings
                        ) { line in
                            if let line = line {
                                tailLock.lock()
                                tailLines.append(line)
                                tailLock.unlock()
                            }
                            finishGroup.leave()
                        }
                    }
                    if Self.hasSpeech(tailSys) {
                        finishGroup.enter()
                        self.transcribeChunk(
                            samples: tailSys,
                            speaker: currentSystemSpeaker,
                            modelURL: modelURL,
                            spec: currentModelSpec,
                            settings: settings
                        ) { line in
                            if let line = line {
                                tailLock.lock()
                                tailLines.append(line)
                                tailLock.unlock()
                            }
                            finishGroup.leave()
                        }
                    }
                }

                finishGroup.wait()

                if !tailLines.isEmpty {
                    self.stateLock.lock()
                    self.pendingLines.append(contentsOf: tailLines)
                    self.stateLock.unlock()
                }

                guard let mid = currentMeetingId, !mid.isEmpty, let token = currentToken, !token.isEmpty else {
                    self.resetSessionState()
                    self.emitState(state: "ended", extra: [:])
                    self.onStatusChange?("Voice ready")
                    completion?()
                    return
                }

                // 1. Flush any pending transcript lines before calling /finish.
                self.flushPendingLinesSync(meetingId: mid, apiBase: currentApiBase, token: token)

                // 2. Finalize the local meeting (triggers Phase 1D summary + commitments + draft).
                let doneSem = DispatchSemaphore(value: 0)
                var finishPayload: [String: Any] = ["meetingId": mid]
                self.postJSON(
                    urlString: "\(currentApiBase)/digby/meetings/local/\(mid)/finish",
                    token: token,
                    body: [:]
                ) { result in
                    switch result {
                    case .success(let json):
                        if let data = json["data"] as? [String: Any] {
                            finishPayload["finalized"] = data["finalized"] ?? "delivered"
                            finishPayload["transcriptLineCount"] = data["transcriptLineCount"] ?? self.totalTranscriptLines
                            if let summary = data["summary"] as? String {
                                finishPayload["summary"] = summary
                            }
                        }
                    case .failure(let err):
                        finishPayload["error"] = err.localizedDescription
                    }
                    doneSem.signal()
                }
                _ = doneSem.wait(timeout: .now() + 45.0)

                self.resetSessionState()
                self.emitState(state: "ended", extra: finishPayload)
                self.onStatusChange?("Voice ready")
                completion?()
            }
        }

        if let stream = streamToStop {
            stream.stopCapture { _ in
                finishPipeline()
            }
        } else {
            finishPipeline()
        }
    }

    // MARK: - Audio Pipeline Setup

    private struct PermissionFailure: Error {
        let permission: String
        let message: String
        let settingsPane: String
    }

    private func checkAndPrepareSystemAudio(
        openSettingsIfDenied: Bool,
        completion: @escaping (Result<SCDisplay, PermissionFailure>) -> Void
    ) {
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
            if let error = error {
                let nsErr = error as NSError
                let isDenied = nsErr.domain == SCStreamErrorDomain
                    || nsErr.code == SCStreamError.userDeclined.rawValue
                    || nsErr.code == -3801
                if openSettingsIfDenied && isDenied {
                    PermissionHelper.shared.request(.screenRecording)
                }
                let msg = isDenied
                    ? "Screen & System Audio Recording permission is required to capture remote meeting audio without a bot. Enable Digby in System Settings → Privacy & Security → Screen & System Audio Recording."
                    : "Couldn't access macOS system audio: \(error.localizedDescription)"
                completion(.failure(PermissionFailure(permission: "screen_recording", message: msg, settingsPane: "Privacy_ScreenCapture")))
                return
            }
            guard let display = content?.displays.first else {
                completion(.failure(PermissionFailure(
                    permission: "screen_recording",
                    message: "No active display was found to attach system audio capture.",
                    settingsPane: "Privacy_ScreenCapture"
                )))
                return
            }
            completion(.success(display))
        }
    }

    private func beginAudioPipelines(
        display: SCDisplay,
        micGranted: Bool,
        meetingId: String,
        agentId: String,
        chatId: String,
        title: String,
        apiBase: String,
        token: String,
        modelURL: URL,
        modelSpec: ASRModelSpec,
        windowSeconds: TimeInterval,
        micSpeaker: String,
        systemSpeaker: String,
        initialWhispers: [[String: Any]]
    ) {
        let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 16_000
        config.channelCount = 1
        // Explicit audio-only footprint: minimal 2x2 @ 1 fps video frame config
        // (no video stream output is attached so video frames are never delivered).
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        config.queueDepth = 3

        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        do {
            try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: systemAudioQueue)
        } catch {
            // Abort the just-created backend session cleanly so no dangling in_meeting row stays open.
            self.postJSON(urlString: "\(apiBase)/digby/meetings/local/\(meetingId)/finish", token: token, body: [:]) { _ in }
            self.emitError("Couldn't attach ScreenCaptureKit audio output: \(error.localizedDescription)")
            return
        }

        sysLock.lock()
        systemSamples.removeAll(keepingCapacity: true)
        systemSamples.reserveCapacity(16_000 * 15)
        sysLock.unlock()

        stream.startCapture { [weak self] error in
            guard let self = self else { return }
            if let error = error {
                let nsErr = error as NSError
                self.postJSON(urlString: "\(apiBase)/digby/meetings/local/\(meetingId)/finish", token: token, body: [:]) { _ in }
                if nsErr.domain == SCStreamErrorDomain || nsErr.code == SCStreamError.userDeclined.rawValue || nsErr.code == -3801 {
                    self.emitPermissionDenied(
                        permission: "screen_recording",
                        message: "Screen & System Audio Recording permission was denied. Enable Digby in System Settings → Privacy & Security → Screen & System Audio Recording.",
                        settingsPane: "Privacy_ScreenCapture"
                    )
                } else {
                    self.emitError("Couldn't start system audio capture: \(error.localizedDescription)")
                }
                return
            }

            var micStarted = false
            var micWarning: String? = nil
            if micGranted {
                if let micErr = self.micCapture.start(settings: VoiceSettingsStore.shared.settings) {
                    micWarning = micErr
                } else {
                    micStarted = true
                }
            } else {
                micWarning = "Microphone access not granted — capturing remote system audio only."
            }

            self.scStream = stream
            self.activityToken = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
                reason: "Digby Local Meeting Capture"
            )

            self.stateLock.lock()
            self.capturing = true
            self.stopping = false
            self.windowInFlight = false
            self.meetingId = meetingId
            self.agentId = agentId
            self.chatId = chatId
            self.meetingTitle = title
            self.apiBase = apiBase
            self.bearerToken = token
            self.activeModelURL = modelURL
            self.activeModelSpec = modelSpec
            self.windowSeconds = windowSeconds
            self.micSpeaker = micSpeaker
            self.systemSpeaker = systemSpeaker
            self.pendingLines = []
            self.totalTranscriptLines = 0
            self.lastWhisperSignature = ""
            self.micCaptureActive = micStarted
            self.stateLock.unlock()

            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                self.windowTimer?.invalidate()
                self.windowTimer = Timer.scheduledTimer(withTimeInterval: windowSeconds, repeats: true) { [weak self] _ in
                    self?.processRollingWindow()
                }
            }

            if !initialWhispers.isEmpty {
                self.emitWhispersIfChanged(meetingId: meetingId, whispers: initialWhispers)
            }

            var extra: [String: Any] = [
                "meetingId": meetingId,
                "agentId": agentId,
                "chatId": chatId,
                "title": title,
                "micActive": micStarted,
                "systemAudioActive": true,
                "windowSeconds": windowSeconds,
                "whispers": initialWhispers,
            ]
            if let warn = micWarning { extra["warning"] = warn }
            self.emitState(state: "capturing", extra: extra)
            self.onStatusChange?("Recording local meeting…")
        }
    }

    // MARK: - Rolling 8–12s Window Transcription & Batch Upload

    private func processRollingWindow() {
        stateLock.lock()
        guard capturing, !stopping, !windowInFlight,
              let mid = meetingId,
              let token = bearerToken,
              let modelURL = activeModelURL else {
            stateLock.unlock()
            return
        }
        windowInFlight = true
        let currentApiBase = apiBase
        let currentModelSpec = activeModelSpec
        let currentMicSpeaker = micSpeaker
        let currentSystemSpeaker = systemSpeaker
        let readMic = micCaptureActive
        stateLock.unlock()

        let micChunk = readMic ? micCapture.drainSamples() : []
        let sysChunk = drainSystemSamples()
        let settings = VoiceSettingsStore.shared.settings

        workQueue.async { [weak self] in
            guard let self = self else { return }
            defer {
                self.stateLock.lock()
                self.windowInFlight = false
                self.stateLock.unlock()
            }

            let group = DispatchGroup()
            var newLines: [[String: Any]] = []
            let linesLock = NSLock()

            if Self.hasSpeech(micChunk) {
                group.enter()
                self.transcribeChunk(
                    samples: micChunk,
                    speaker: currentMicSpeaker,
                    modelURL: modelURL,
                    spec: currentModelSpec,
                    settings: settings
                ) { line in
                    if let line = line {
                        linesLock.lock()
                        newLines.append(line)
                        linesLock.unlock()
                    }
                    group.leave()
                }
            }

            if Self.hasSpeech(sysChunk) {
                group.enter()
                self.transcribeChunk(
                    samples: sysChunk,
                    speaker: currentSystemSpeaker,
                    modelURL: modelURL,
                    spec: currentModelSpec,
                    settings: settings
                ) { line in
                    if let line = line {
                        linesLock.lock()
                        newLines.append(line)
                        linesLock.unlock()
                    }
                    group.leave()
                }
            }

            group.wait()

            if !newLines.isEmpty {
                self.stateLock.lock()
                self.pendingLines.append(contentsOf: newLines)
                self.stateLock.unlock()
            }

            self.flushPendingLinesSync(meetingId: mid, apiBase: currentApiBase, token: token)
        }
    }

    private func transcribeChunk(
        samples: [Float],
        speaker: String,
        modelURL: URL,
        spec: ASRModelSpec,
        settings: VoiceSettingsData,
        completion: @escaping ([String: Any]?) -> Void
    ) {
        let spokenAt = Self.isoFormatter.string(from: Date())
        TranscribeEngine.shared.transcribe(
            pcm16k: samples,
            modelURL: modelURL,
            language: settings.language,
            vocabulary: settings.vocabulary,
            vocabularySupport: spec.vocabularySupport,
            unloadIdleMinutes: settings.unloadIdleMinutes
        ) { result in
            switch result {
            case .success(let output):
                let cleaned = Self.cleanTranscriptFragment(output.text)
                if cleaned.isEmpty {
                    completion(nil)
                } else {
                    completion([
                        "speaker": speaker,
                        "text": String(cleaned.prefix(2000)),
                        "spokenAt": spokenAt,
                    ])
                }
            case .failure:
                completion(nil)
            }
        }
    }

    private func flushPendingLinesSync(meetingId: String, apiBase: String, token: String) {
        while true {
            stateLock.lock()
            guard !pendingLines.isEmpty else {
                stateLock.unlock()
                return
            }
            let count = min(Self.maxLinesPerBatch, pendingLines.count)
            let batch = Array(pendingLines.prefix(count))
            pendingLines.removeFirst(count)
            stateLock.unlock()

            let sem = DispatchSemaphore(value: 0)
            var ok = false
            postJSON(
                urlString: "\(apiBase)/digby/meetings/local/\(meetingId)/lines",
                token: token,
                body: ["lines": batch]
            ) { [weak self] result in
                defer { sem.signal() }
                guard let self = self else { return }
                switch result {
                case .success(let json):
                    ok = true
                    if let data = json["data"] as? [String: Any] {
                        if let lineCount = data["transcriptLineCount"] as? Int {
                            self.stateLock.lock()
                            self.totalTranscriptLines = lineCount
                            self.stateLock.unlock()
                        }
                        if let whispers = data["whispers"] as? [[String: Any]] {
                            self.emitWhispersIfChanged(meetingId: meetingId, whispers: whispers)
                        }
                        self.emitState(
                            state: self.isCapturing ? "capturing" : "stopping",
                            extra: [
                                "meetingId": meetingId,
                                "transcriptLineCount": self.totalTranscriptLines,
                                "incrementalPassRan": (data["incrementalPassRan"] as? Bool) ?? false,
                            ]
                        )
                    }
                case .failure:
                    // Re-queue failed batch (bounded) for the next flush attempt.
                    self.stateLock.lock()
                    if self.pendingLines.count + batch.count <= 500 {
                        self.pendingLines.insert(contentsOf: batch, at: 0)
                    }
                    self.stateLock.unlock()
                }
            }
            _ = sem.wait(timeout: .now() + 20.0)
            if !ok { return }
        }
    }

    // MARK: - SCStreamOutput & SCStreamDelegate

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .audio, CMSampleBufferIsValid(sampleBuffer) else { return }
        let pcm16k = Self.extractMono16kFloatPCM(from: sampleBuffer)
        guard !pcm16k.isEmpty else { return }

        sysLock.lock()
        if systemSamples.count + pcm16k.count <= Self.maxSystemBufferSamples {
            systemSamples.append(contentsOf: pcm16k)
        } else {
            let overflow = (systemSamples.count + pcm16k.count) - Self.maxSystemBufferSamples
            if overflow < systemSamples.count {
                systemSamples.removeFirst(overflow)
                systemSamples.append(contentsOf: pcm16k)
            } else {
                systemSamples = Array(pcm16k.suffix(Self.maxSystemBufferSamples))
            }
        }
        sysLock.unlock()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        guard isCapturing else { return }
        emitError("System audio capture interrupted: \(error.localizedDescription)")
        stop(completion: nil)
    }

    private func drainSystemSamples() -> [Float] {
        sysLock.lock()
        let out = systemSamples
        systemSamples.removeAll(keepingCapacity: true)
        sysLock.unlock()
        return out
    }

    // MARK: - PCM Extraction & Resampling to 16 kHz Mono Float32

    private static func extractMono16kFloatPCM(from sampleBuffer: CMSampleBuffer) -> [Float] {
        guard let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(fmtDesc) else {
            return []
        }
        let asbd = asbdPtr.pointee
        guard asbd.mFormatID == kAudioFormatLinearPCM, asbd.mSampleRate > 0 else { return [] }

        let numFrames = CMSampleBufferGetNumSamples(sampleBuffer)
        guard numFrames > 0 else { return [] }

        let channels = max(1, Int(asbd.mChannelsPerFrame))
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isSignedInt = (asbd.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0

        let bufferCount = isNonInterleaved ? channels : 1
        let listSize = MemoryLayout<AudioBufferList>.size + max(0, bufferCount - 1) * MemoryLayout<AudioBuffer>.size
        let rawList = UnsafeMutableRawPointer.allocate(byteCount: listSize, alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { rawList.deallocate() }
        let ablPtr = rawList.bindMemory(to: AudioBufferList.self, capacity: 1)

        var blockBuffer: CMBlockBuffer?
        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: ablPtr,
            bufferListSize: listSize,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &blockBuffer
        )
        guard status == noErr else { return [] }

        let buffers = UnsafeMutableAudioBufferListPointer(ablPtr)
        guard !buffers.isEmpty else { return [] }

        var mono = [Float](repeating: 0, count: numFrames)

        if isFloat && asbd.mBitsPerChannel == 32 {
            if isNonInterleaved {
                let activeChannels = min(channels, buffers.count)
                let inv = 1.0 / Float(max(1, activeChannels))
                for ch in 0..<activeChannels {
                    guard let mData = buffers[ch].mData else { continue }
                    let count = min(numFrames, Int(buffers[ch].mDataByteSize) / MemoryLayout<Float>.size)
                    let ptr = mData.assumingMemoryBound(to: Float.self)
                    for i in 0..<count {
                        let v = ptr[i]
                        if v.isFinite { mono[i] += v * inv }
                    }
                }
            } else if let mData = buffers[0].mData {
                let totalFloats = Int(buffers[0].mDataByteSize) / MemoryLayout<Float>.size
                let frames = min(numFrames, totalFloats / channels)
                let ptr = mData.assumingMemoryBound(to: Float.self)
                let inv = 1.0 / Float(channels)
                for i in 0..<frames {
                    var sum: Float = 0
                    for ch in 0..<channels {
                        let v = ptr[i * channels + ch]
                        if v.isFinite { sum += v }
                    }
                    mono[i] = sum * inv
                }
            }
        } else if isSignedInt && asbd.mBitsPerChannel == 16 {
            let scale: Float = 1.0 / 32768.0
            if isNonInterleaved {
                let activeChannels = min(channels, buffers.count)
                let inv = scale / Float(max(1, activeChannels))
                for ch in 0..<activeChannels {
                    guard let mData = buffers[ch].mData else { continue }
                    let count = min(numFrames, Int(buffers[ch].mDataByteSize) / MemoryLayout<Int16>.size)
                    let ptr = mData.assumingMemoryBound(to: Int16.self)
                    for i in 0..<count {
                        mono[i] += Float(ptr[i]) * inv
                    }
                }
            } else if let mData = buffers[0].mData {
                let totalShorts = Int(buffers[0].mDataByteSize) / MemoryLayout<Int16>.size
                let frames = min(numFrames, totalShorts / channels)
                let ptr = mData.assumingMemoryBound(to: Int16.self)
                let inv = scale / Float(channels)
                for i in 0..<frames {
                    var sum: Float = 0
                    for ch in 0..<channels {
                        sum += Float(ptr[i * channels + ch])
                    }
                    mono[i] = sum * inv
                }
            }
        } else {
            return []
        }

        // Clamp and resample linearly to 16 kHz when source rate differs (e.g. 48 kHz).
        for i in 0..<mono.count {
            mono[i] = max(-1.0, min(1.0, mono[i]))
        }
        if abs(asbd.mSampleRate - 16_000.0) < 1.0 {
            return mono
        }
        let ratio = asbd.mSampleRate / 16_000.0
        let outCount = max(1, Int(Double(mono.count) / ratio))
        var resampled = [Float](repeating: 0, count: outCount)
        for i in 0..<outCount {
            let srcPos = Double(i) * ratio
            let idx = Int(srcPos)
            let frac = Float(srcPos - Double(idx))
            let a = mono[min(idx, mono.count - 1)]
            let b = mono[min(idx + 1, mono.count - 1)]
            resampled[i] = a + (b - a) * frac
        }
        return resampled
    }

    // MARK: - Helpers (Model Resolution, Permissions, HTTP, WKWebView Events)

    private func resolveLocalModel(settings: VoiceSettingsData) -> (url: URL, spec: ASRModelSpec)? {
        if settings.modelId != "apple_speech", let url = ModelManager.shared.resolvedModelURL(for: settings) {
            return (url, ASRModelSpec.find(settings.modelId))
        }
        for spec in ASRModelSpec.catalog where !spec.isBuiltIn {
            if let url = ModelManager.shared.installState(for: spec).fileURL {
                return (url, spec)
            }
        }
        return nil
    }

    private func requestMicrophoneAccess(completion: @escaping (Bool) -> Void) {
        if #available(macOS 14.0, *) {
            switch AVAudioApplication.shared.recordPermission {
            case .granted:
                completion(true)
            case .denied:
                completion(false)
            case .undetermined:
                AVAudioApplication.requestRecordPermission { granted in
                    DispatchQueue.main.async { completion(granted) }
                }
            @unknown default:
                completion(false)
            }
        } else {
            switch AVCaptureDevice.authorizationStatus(for: .audio) {
            case .authorized:
                completion(true)
            case .denied, .restricted:
                completion(false)
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    DispatchQueue.main.async { completion(granted) }
                }
            @unknown default:
                completion(false)
            }
        }
    }

    private func fetchToken(completion: @escaping (String?) -> Void) {
        if let provider = authTokenProvider {
            provider(completion)
        } else {
            completion(nil)
        }
    }

    private func sanitizeApiBase(_ raw: String?) -> String {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let u = URL(string: raw),
              let scheme = u.scheme?.lowercased(),
              let host = u.host?.lowercased() else {
            return Self.defaultApiBase
        }
        let allowed = (scheme == "https" && DigbyServerConfig.shared.isAppHost(host))
            || (scheme == "http" && DigbyServerConfig.isLocalOrLanHost(host))
        guard allowed else { return Self.defaultApiBase }
        return raw.hasSuffix("/") ? String(raw.dropLast()) : raw
    }

    private static func hasSpeech(_ pcm: [Float]) -> Bool {
        guard pcm.count >= minSpeechSamples else { return false }
        var sumSq: Float = 0
        for s in pcm { sumSq += s * s }
        let rms = sqrt(sumSq / Float(pcm.count))
        return rms >= speechRmsThreshold
    }

    private static func cleanTranscriptFragment(_ raw: String) -> String {
        let trimmed = raw
            .replacingOccurrences(of: "[BLANK_AUDIO]", with: "")
            .replacingOccurrences(of: "(silence)", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed
    }

    private func postJSON(
        urlString: String,
        token: String,
        body: [String: Any],
        completion: @escaping (Result<[String: Any], Error>) -> Void
    ) {
        guard let url = URL(string: urlString) else {
            completion(.failure(NSError(domain: "ai.digby.local-meeting", code: -1, userInfo: [NSLocalizedDescriptionKey: "Invalid API URL"])))
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 30
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        do {
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        } catch {
            completion(.failure(error))
            return
        }

        URLSession.shared.dataTask(with: req) { data, response, error in
            if let error = error {
                completion(.failure(error))
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let parsed = (data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
            if status >= 200 && status < 300 {
                completion(.success(parsed))
            } else {
                let errMsg = (parsed["error"] as? String) ?? "HTTP \(status)"
                completion(.failure(NSError(domain: "ai.digby.local-meeting", code: status, userInfo: [NSLocalizedDescriptionKey: errMsg])))
            }
        }.resume()
    }

    private func resetSessionState() {
        stateLock.lock()
        capturing = false
        stopping = false
        windowInFlight = false
        meetingId = nil
        agentId = nil
        chatId = nil
        meetingTitle = ""
        bearerToken = nil
        pendingLines = []
        totalTranscriptLines = 0
        lastWhisperSignature = ""
        micCaptureActive = false
        stateLock.unlock()
    }

    private func emitState(state: String, extra: [String: Any]) {
        var payload = extra
        payload["state"] = state
        dispatchWebEvent(name: "digby:local-meeting-state", detail: payload)
    }

    private func emitError(_ message: String) {
        onStatusChange?("Voice ready")
        emitState(state: "error", extra: ["error": message])
    }

    private func emitPermissionDenied(permission: String, message: String, settingsPane: String) {
        onStatusChange?("Voice ready")
        emitState(state: "permission_denied", extra: [
            "permission": permission,
            "error": message,
            "settingsPane": settingsPane,
        ])
    }

    private func emitWhispersIfChanged(meetingId: String, whispers: [[String: Any]]) {
        let ids = whispers.compactMap { $0["id"] as? String }.joined(separator: ",")
        stateLock.lock()
        if ids == lastWhisperSignature && !ids.isEmpty {
            stateLock.unlock()
            return
        }
        lastWhisperSignature = ids
        stateLock.unlock()

        dispatchWebEvent(name: "digby:local-meeting-whispers", detail: [
            "meetingId": meetingId,
            "whispers": whispers,
        ])
    }

    private func dispatchWebEvent(name: String, detail: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.dispatchEvent(new CustomEvent('\(name)', { detail: \(json) }));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private static func openPrivacyPane(_ pane: String) {
        DispatchQueue.main.async {
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") {
                NSWorkspace.shared.open(url)
            }
        }
    }
}
