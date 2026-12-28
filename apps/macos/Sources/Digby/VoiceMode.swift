import AudioToolbox
import AVFoundation
import Cocoa
import CoreAudio
import Speech
import WebKit

// ── Digby Voice Dictation & System-Wide Voice Command Controller ─────────────
// Supports two on-device ASR backends:
//   1. Primary: `transcribe.cpp` Metal GGUF engine — captures 16 kHz mono
//      Float32 PCM via AudioCaptureSession (AVCaptureSession), transcribes
//      locally on Apple Silicon GPU, runs on-device correction (filler words,
//      spoken formatting/symbols, word replacements, custom vocabulary, Apple
//      Intelligence cleanup), and optionally runs Digby voice rewrite/generate
//      commands at the cursor in ANY macOS application.
//   2. Built-in fallback: Apple Speech (`SFSpeechRecognizer`) with long-utterance
//      segmentation (ticket 9255c3f0) when selected or when no GGUF model is
//      installed yet.
//
// Status is surfaced in the floating non-activating DictationHUD pill (branded
// "Digby"), the menu bar icon, the composer mic button (`digby:voice`), and the
// Voice menu — NEVER in window.title (fixes the title-bar flashing bug).

enum VoiceState {
    case idle
    case recording
    case transcribing
    case rewriting
    case awaitingReply
}

final class VoiceController: NSObject {
    /// Status line shown in the Voice menu (NEVER mutated onto window.title).
    private(set) var status: String = "Voice ready" {
        didSet { onStatusChange?(status) }
    }
    /// Menu hookup, set by the AppDelegate.
    var onStatusChange: ((String) -> Void)?
    /// Live state hookup for the menu bar icon, set by the AppDelegate.
    var onStateChange: ((VoiceState) -> Void)?
    /// Tells VoiceController whether the Sidebar Browser (rather than Digby's
    /// main chat webView) currently has keyboard focus.
    var isSidebarFocusedProvider: (() -> Bool)?
    /// Supplies the signed-in Digby Bearer token for cloud voice rewrites.
    var authTokenProvider: ((@escaping (String?) -> Void) -> Void)?
    /// Refreshes an expired Bearer token via `/api/auth/refresh` on HTTP 401.
    var authTokenRefreshProvider: ((@escaping (String?) -> Void) -> Void)?
    /// Optional Phase 4 zero-LLM instant local command hook for hands-free utterances.
    /// Returns true if the command executed locally and should not be sent to chat.
    var onHandsFreeInstantCommand: ((String) -> Bool)?
    /// Dedicated Digby Computer Use Live Overlay utterance callback (routes spoken commands
    /// directly to `AppDelegate.routeLiveOverlayPrompt` — NEVER into web chat!).
    var onLiveOverlayUtterance: ((String) -> Void)?
    /// Invoked immediately when a multilingual stop phrase is spoken in Live Overlay mode.
    var onLiveOverlayStopCommand: ((String) -> Void)?
    /// Invoked on main thread when Live Overlay voice active/phase state changes.
    var onLiveOverlayStateChange: ((Bool, String) -> Void)?
    /// "Speak Replies Automatically" — persisted; when OFF the reply watcher
    /// is skipped (PTT still transcribes + sends).
    var speakReplies: Bool {
        get { UserDefaults.standard.object(forKey: "voiceSpeakReplies") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "voiceSpeakReplies") }
    }

    private weak var webView: WKWebView?
    private weak var hostWindow: NSWindow?
    private let hud = DictationHUD()
    private(set) var state: VoiceState = .idle {
        didSet { onStateChange?(state) }
    }

    // Reliable 16 kHz mono Float32 PCM recorder (AVCaptureSession)
    private let captureSession = AudioCaptureSession()
    private var usingLocalGGUF = false
    private var usingCloudASR = false
    private var initiatedFromComposerBridge = false
    /// Live Ghost-chat posture mirrored from the web composer (`setGhostContext`)
    /// so BOTH composer-mic taps and global hotkeys enforce zero cloud ASR, zero
    /// cloud rewrite, zero cloud Apple Speech, and zero voice-history persistence.
    private(set) var activeGhostMode = false
    private(set) var activeGhostChatId: String? = nil
    private var recordingGhostMode = false
    private var recordingGhostChatId: String? = nil
    private var activeModelURL: URL?
    private var activeModelSpec: ASRModelSpec = ASRModelSpec.find("parakeet_unified_en")
    private var activeTarget: DictationTarget = DictationTarget(
        app: nil,
        bundleIdentifier: Bundle.main.bundleIdentifier,
        appName: "Digby",
        isDigbyMainChat: true,
        selectedText: nil,
        fieldText: nil
    )
    private var recordingStartTime: Date?
    private var transcribeStartedAt: Date?
    private var transcribeWatchdog: Timer?
    private var lastToggleTriggerTime: Date = .distantPast
    private var hudTimer: Timer?

    // Built-in Apple Speech fallback (with 9255c3f0 long-utterance segmentation)
    private lazy var recognizer: SFSpeechRecognizer? = {
        SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer(locale: Locale.current)
    }()
    private var audioEngine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private static let segmentSeconds: TimeInterval = 45
    private static let audioRingSeconds: TimeInterval = 1.5
    private static let finalizeGrace: TimeInterval = 4
    private var rotationTimer: Timer?
    private var sealedText = ""
    private var liveSegment = ""
    private var ringTail = ""
    private var fullTranscript: String {
        if sealedText.isEmpty { return liveSegment }
        return liveSegment.isEmpty ? sealedText : sealedText + " " + liveSegment
    }
    private var audioRing: [AVAudioPCMBuffer] = []
    private var audioRingDuration: Double = 0
    private let ringLock = NSLock()
    private var stopping = false
    private var finalizeTimer: Timer?
    private var stoppingForSend = false
    private var dictating = false
    private var cancelledByUser = false

    // MARK: - Unified Hands-Free Voice Session (Room-Calibrated 2-Stage VAD + Echo Guard)
    private enum HandsFreeUtteranceStage {
        case idle
        case pending
        case confirmed
    }
    private let handsFreeCapture = AudioCaptureSession()
    private let handsFreeStreamingSpeech = StreamingSpeechSession()
    private let handsFreeLock = NSLock()
    private var handsFreeActive = false
    private var handsFreeLiveOverlayMode = false
    private var handsFreeUsingAEC = false
    private var handsFreeGhost = false
    private var handsFreeChatId: String? = nil
    private var handsFreeBoundary = SpeechBoundary()
    private var handsFreePreRoll: [Float] = []
    private var handsFreeUtterancePCM: [Float] = []
    private var handsFreeUtteranceStage: HandsFreeUtteranceStage = .idle
    private var handsFreeUtteranceEpoch: UInt64 = 0
    private var handsFreeOutputIsHeadphones = false
    private var handsFreeWebSpeaking = false
    private var handsFreeWebStoppedUptime: TimeInterval = 0
    private var handsFreeLiveInterimCaption: String = ""
    private var speculativeDispatched = false
    private var speculativeEpoch: UInt64 = 0
    private var speculativeBaselineRms: Float = 0.002
    private var speculativeResultText: String? = nil
    private var speculativeResultEpoch: UInt64 = 0
    private var handsFreeTranscribingCount = 0
    private var handsFreeLastHudPush: TimeInterval = 0
    /// Cached running macOS regular app names refreshed on the main thread so
    /// background audio queues (`runSpeculativeLocalTranscribe`) NEVER touch
    /// `NSWorkspace.shared` off the main thread.
    private var cachedRunningAppNames: [String] = []

    var isLiveOverlayVoiceActive: Bool {
        handsFreeLock.lock()
        let v = handsFreeActive && handsFreeLiveOverlayMode
        handsFreeLock.unlock()
        return v
    }

    init(webView: WKWebView, window: NSWindow) {
        self.webView = webView
        self.hostWindow = window
        super.init()
        hud.onStop = { [weak self] in
            guard let self = self, self.state == .recording else { return }
            self.stopRecording(send: !self.dictating && VoiceSettingsStore.shared.settings.autoSendOnShortcut)
        }
        hud.onCancel = { [weak self] in
            self?.cancelActiveRecording()
        }
        VoiceSettingsWindowController.shared.onInsertFromHistory = { [weak self] text in
            self?.deliverTranscript(text, autoSend: false)
        }
        captureSession.onLevel = { [weak self] rms in
            self?.hud.pushLevel(rms)
        }
        setupHandsFreeCallbacks()
        // Pre-warm the selected local GGUF model in the background if ready on disk.
        let s = VoiceSettingsStore.shared.settings
        if TranscribeEngine.shared.isLibraryAvailable,
           let url = ModelManager.shared.resolvedModelURL(for: s) {
            TranscribeEngine.shared.preload(modelURL: url, unloadIdleMinutes: s.unloadIdleMinutes)
        }
    }

    // MARK: - Public entry points

    /// Push-to-talk toggle (⇧⌘Space / ⌃⇧Space / Voice menu / Menu bar).
    @objc func togglePushToTalk() {
        let now = Date()
        if now.timeIntervalSince(lastToggleTriggerTime) < 0.22 { return }
        lastToggleTriggerTime = now
        switch state {
        case .idle:
            let autoSend = VoiceSettingsStore.shared.settings.autoSendOnShortcut
            beginVoiceCapture(isDictation: !autoSend)
        case .recording:
            stopRecording(send: !dictating)
        case .transcribing, .rewriting:
            break
        case .awaitingReply:
            cancelAwaitingReply()
            let autoSend = VoiceSettingsStore.shared.settings.autoSendOnShortcut
            beginVoiceCapture(isDictation: !autoSend)
        }
    }

    /// Hold-to-talk start (called when modifier shortcut is pressed down).
    func startHoldDictation() {
        guard state == .idle else { return }
        let autoSend = VoiceSettingsStore.shared.settings.autoSendOnShortcut
        beginVoiceCapture(isDictation: !autoSend)
    }

    /// Hold-to-talk finish (called when modifier shortcut is released).
    func finishHoldDictation() {
        guard state == .recording else { return }
        stopRecording(send: !dictating)
    }

    /// Composer-mic toggle from the web app (dictation bridge). First tap
    /// starts the native recorder; the second stops it, runs on-device or
    /// Digby Cloud ASR + correction, and inserts the text into the composer
    /// (never auto-sent and never hijacked by external-app focus).
    func toggleDictation() {
        switch state {
        case .idle:
            cancelAwaitingReply()
            beginVoiceCapture(isDictation: true, fromComposerBridge: true)
        case .recording:
            if dictating {
                postVoiceState("transcribing")
                stopRecording(send: false)
            } else {
                stopRecording(send: true)
            }
        case .transcribing, .rewriting:
            // Escape hatch if an async backend stalled for > 12s so the mic never locks permanently.
            if let started = transcribeStartedAt, Date().timeIntervalSince(started) > 12 {
                resetStuckTranscription(message: "Transcription timed out — try again")
            }
        case .awaitingReply:
            cancelAwaitingReply()
            toggleDictation()
        }
    }

    /// Cancel an active recording (Escape key or HUD cancel button) without
    /// transcribing or inserting anything.
    func cancelActiveRecording() {
        guard state == .recording else { return }
        cancelledByUser = true
        stopping = true
        dictating = false
        usingLocalGGUF = false
        usingCloudASR = false
        initiatedFromComposerBridge = false
        recordingGhostMode = false
        recordingGhostChatId = nil
        cancelTranscribeWatchdog()
        stopAudioEngineAndTimers()
        captureSession.cancel()
        request?.endAudio()
        request = nil
        task?.cancel()
        task = nil
        state = .idle
        status = "Voice ready"
        postVoiceState("idle")
        hud.update(mode: .hidden, position: VoiceSettingsStore.shared.settings.indicatorPosition, anchorWindow: hostWindow)
    }

    private func beginVoiceCapture(isDictation: Bool, fromComposerBridge: Bool = false) {
        initiatedFromComposerBridge = fromComposerBridge
        if fromComposerBridge {
            // Clicked directly inside Digby's composer — ALWAYS deliver back to Digby's main chat
            // regardless of sidebar focus, auxiliary panels (SpellChecker/Settings), or transcript selection.
            activeTarget = DictationTarget(
                app: NSRunningApplication.current,
                bundleIdentifier: Bundle.main.bundleIdentifier,
                appName: "Digby",
                isDigbyMainChat: true,
                selectedText: nil,
                fieldText: nil
            )
        } else {
            // Snapshot the frontmost app + any selected text BEFORE recording begins!
            activeTarget = SystemDictation.captureTarget(
                mainWindow: hostWindow,
                isSidebarFocused: isSidebarFocusedProvider?() ?? false
            )
            if activeTarget.isDigbyMainChat {
                captureDigbyComposerSelectionAsync()
            }
        }

        let isGhost = activeTarget.isDigbyMainChat && activeGhostMode
        recordingGhostMode = isGhost
        recordingGhostChatId = isGhost ? activeGhostChatId : nil

        let settings = VoiceSettingsStore.shared.settings
        let resolvedURL = TranscribeEngine.shared.isLibraryAvailable
            ? ModelManager.shared.resolvedModelURL(for: settings)
            : nil
        let wantLocalGGUF = (resolvedURL != nil && settings.modelId != "apple_speech")
        let wantCloudASR = (!wantLocalGGUF && settings.modelId != "apple_speech")
        let needAppleSpeech = (!wantLocalGGUF && !wantCloudASR)

        if isGhost && needAppleSpeech && !(recognizer?.supportsOnDeviceRecognition ?? false) {
            let msg = "Ghost chat voice stays local — download an on-device Digby Voice model in Dictation Settings."
            status = msg
            postVoiceState("idle", error: msg)
            hud.update(mode: .notice(msg, isError: true), position: settings.indicatorPosition, anchorWindow: hostWindow)
            return
        }

        requestAuthorizations(requireSpeechRecognition: needAppleSpeech) { [weak self] granted in
            guard let self = self else { return }
            guard granted else {
                self.postVoiceState("idle", error: self.status)
                return
            }
            self.dictating = isDictation
            self.cancelledByUser = false
            let started: Bool
            if wantLocalGGUF, let modelURL = resolvedURL {
                started = self.startLocalGGUFRecording(modelURL: modelURL, settings: settings)
            } else if wantCloudASR {
                started = self.startCloudASRRecording(settings: settings)
            } else {
                started = self.startRecording()
            }
            if started {
                self.postVoiceState("recording")
            } else {
                self.dictating = false
                self.usingLocalGGUF = false
                self.usingCloudASR = false
                self.postVoiceState("idle", error: self.status)
                self.hud.update(
                    mode: .notice(self.status, isError: true),
                    position: settings.indicatorPosition,
                    anchorWindow: self.hostWindow
                )
            }
        }
    }

    /// Read any highlighted text inside Digby's own composer/webview so rewrite
    /// voice commands work inside Digby too.
    private func captureDigbyComposerSelectionAsync() {
        let js = """
        (function() {
          const el = document.activeElement;
          if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
            const s = el.selectionStart || 0, e = el.selectionEnd || 0;
            return { selected: e > s ? el.value.slice(s, e) : '', field: el.value || '' };
          }
          const sel = window.getSelection ? String(window.getSelection()) : '';
          return { selected: sel, field: '' };
        })()
        """
        webView?.evaluateJavaScript(js) { [weak self] res, _ in
            guard let self = self, let dict = res as? [String: Any] else { return }
            if let sel = dict["selected"] as? String, !sel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                self.activeTarget.selectedText = sel
            }
            if let fld = dict["field"] as? String, !fld.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                self.activeTarget.fieldText = fld
            }
        }
    }

    /// Mirror the recorder's state onto the web mic button
    /// (use-voice-composer.ts listens for `digby:voice` on window).
    private func postVoiceState(_ voiceState: String, error: String? = nil) {
        let js: String
        if let err = error, !err.isEmpty {
            js = "window.dispatchEvent(new CustomEvent('digby:voice', { detail: { state: '\(voiceState)', error: \(jsStringLiteral(err)) } }));"
        } else {
            js = "window.dispatchEvent(new CustomEvent('digby:voice', { detail: { state: '\(voiceState)' } }));"
        }
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func playSound(start: Bool) {
        let s = VoiceSettingsStore.shared.settings
        guard s.soundEffects else { return }
        let name = start ? "Tink" : "Pop"
        if let snd = NSSound(named: NSSound.Name(name)) {
            snd.volume = Float(max(0.05, min(1.0, s.soundVolume)))
            snd.play()
        }
    }

    // MARK: - Permissions

    /// MIC FIRST, UNCONDITIONALLY (ticket 8b13ec2b). Requests Microphone before
    /// Speech Recognition so Digby always registers under Privacy & Security →
    /// Microphone. When using a local Digby Voice model, Apple Speech Recognition
    /// authorization is not even needed.
    private func requestAuthorizations(requireSpeechRecognition: Bool = true, completion: @escaping (Bool) -> Void) {
        requestMicPermission { [weak self] micGranted in
            guard let self = self else { return }
            guard micGranted else {
                self.status = "Microphone not authorized"
                self.permissionAlert(
                    "Microphone Needed",
                    "Digby uses the microphone for on-device voice dictation. macOS only lists an app under Privacy & Security → Microphone after the app asks — turn Digby on there, then try again.",
                    pane: "Privacy_Microphone")
                completion(false)
                return
            }
            guard requireSpeechRecognition else {
                completion(true)
                return
            }
            SFSpeechRecognizer.requestAuthorization { speechStatus in
                DispatchQueue.main.async {
                    guard speechStatus == .authorized else {
                        self.status = "Speech recognition not authorized"
                        self.permissionAlert(
                            "Speech Recognition Needed",
                            "Apple Speech fallback requires Speech Recognition permission. Enable it in System Settings → Privacy & Security → Speech Recognition, or download a Digby Voice model in Voice → Dictation Settings.",
                            pane: "Privacy_SpeechRecognition")
                        completion(false)
                        return
                    }
                    completion(true)
                }
            }
        }
    }

    private func requestMicPermission(_ handler: @escaping (Bool) -> Void) {
        if AVCaptureDevice.authorizationStatus(for: .audio) == .authorized {
            handler(true)
            return
        }
        if #available(macOS 14.0, *) {
            AVAudioApplication.requestRecordPermission { granted in
                DispatchQueue.main.async { handler(granted) }
            }
        } else {
            AVCaptureDevice.requestAccess(for: .audio) { granted in
                DispatchQueue.main.async { handler(granted) }
            }
        }
    }

    private func permissionAlert(_ title: String, _ message: String, pane: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = message
        a.addButton(withTitle: "Open Settings")
        a.addButton(withTitle: "Not Now")
        if a.runModal() == .alertFirstButtonReturn {
            NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!)
        }
    }

    // MARK: - Audio Input Device Selection

    private func configureInputDevice(on engine: AVAudioEngine, settings: VoiceSettingsData) {
        var targetDeviceID: AudioDeviceID?
        if let uid = settings.inputDeviceUID, !uid.isEmpty {
            targetDeviceID = AudioDeviceCatalog.deviceID(forUID: uid)
        } else if settings.avoidBluetoothMic && AudioDeviceCatalog.defaultInputDeviceIsBluetooth() {
            targetDeviceID = AudioDeviceCatalog.preferredNonBluetoothDeviceID()
        }
        guard var devID = targetDeviceID, let audioUnit = engine.inputNode.audioUnit else { return }
        _ = AudioUnitSetProperty(
            audioUnit,
            kAudioOutputUnitProperty_CurrentDevice,
            kAudioUnitScope_Global,
            0,
            &devID,
            UInt32(MemoryLayout<AudioDeviceID>.size)
        )
    }

    // MARK: - Recording Path A: Local GGUF & Digby Cloud ASR (via reliable AudioCaptureSession)

    @discardableResult
    private func startCloudASRRecording(settings: VoiceSettingsData) -> Bool {
        guard state == .idle else { return false }
        cancelFinalizeTimer()

        usingLocalGGUF = false
        usingCloudASR = true
        activeModelURL = nil
        stopping = false
        stoppingForSend = false

        if let err = captureSession.start(settings: settings) {
            usingCloudASR = false
            status = err
            return false
        }

        state = .recording
        recordingStartTime = Date()
        playSound(start: true)

        let badge = currentHUDBadge()
        status = "Listening…"
        hud.update(mode: .recording(badge: badge, elapsedSec: 0), position: settings.indicatorPosition, anchorWindow: hostWindow)

        hudTimer?.invalidate()
        hudTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            guard let self = self, self.state == .recording, let t0 = self.recordingStartTime else { return }
            let elapsed = Int(Date().timeIntervalSince(t0))
            self.hud.update(
                mode: .recording(badge: self.currentHUDBadge(), elapsedSec: elapsed),
                position: VoiceSettingsStore.shared.settings.indicatorPosition,
                anchorWindow: self.hostWindow
            )
        }
        return true
    }

    @discardableResult
    private func startLocalGGUFRecording(modelURL: URL, settings: VoiceSettingsData) -> Bool {
        guard state == .idle else { return false }
        cancelFinalizeTimer()

        usingLocalGGUF = true
        usingCloudASR = false
        activeModelURL = modelURL
        activeModelSpec = (settings.modelId == "custom")
            ? ASRModelSpec(
                id: "custom",
                name: modelURL.deletingPathExtension().lastPathComponent,
                subtitle: "Custom GGUF",
                filename: modelURL.lastPathComponent,
                repository: nil,
                revision: nil,
                expectedBytes: 0,
                sha256: nil,
                languages: ["*"],
                supportsAutoLanguage: true,
                vocabularySupport: .prompt,
                isBuiltIn: false
            )
            : ASRModelSpec.find(settings.modelId)

        stopping = false
        stoppingForSend = false

        if let err = captureSession.start(settings: settings) {
            status = err
            return false
        }

        state = .recording
        recordingStartTime = Date()
        playSound(start: true)

        let badge = currentHUDBadge()
        status = "Listening…"
        hud.update(mode: .recording(badge: badge, elapsedSec: 0), position: settings.indicatorPosition, anchorWindow: hostWindow)

        hudTimer?.invalidate()
        hudTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            guard let self = self, self.state == .recording, let t0 = self.recordingStartTime else { return }
            let elapsed = Int(Date().timeIntervalSince(t0))
            self.hud.update(
                mode: .recording(badge: self.currentHUDBadge(), elapsedSec: elapsed),
                position: VoiceSettingsStore.shared.settings.indicatorPosition,
                anchorWindow: self.hostWindow
            )
        }
        return true
    }

    private func finishLocalGGUFRecording(send: Bool) {
        guard state == .recording else { return }
        state = .transcribing
        armTranscribeWatchdog()
        stopping = true
        stopAudioEngineAndTimers()
        playSound(start: false)

        let samples = captureSession.stop()

        let settings = VoiceSettingsStore.shared.settings
        let modelName = historyModelName(activeModelSpec.name)
        let target = activeTarget
        let fromBridge = initiatedFromComposerBridge
        guard let modelURL = activeModelURL, samples.count > 1600 else {
            cancelTranscribeWatchdog()
            state = .idle
            dictating = false
            usingLocalGGUF = false
            status = "No speech detected"
            postVoiceState("idle")
            hud.update(mode: .notice("No speech detected", isError: false), position: settings.indicatorPosition, anchorWindow: hostWindow)
            return
        }

        status = "Transcribing…"
        postVoiceState("transcribing")
        hud.update(mode: .transcribing(badge: "Digby"), position: settings.indicatorPosition, anchorWindow: hostWindow)

        let shouldAutoSend = send && !dictating && target.isDigbyMainChat && !fromBridge
        let spec = activeModelSpec
        let isGhost = recordingGhostMode
        let ghostChatId = recordingGhostChatId
        TranscribeEngine.shared.transcribe(
            pcm16k: samples,
            modelURL: modelURL,
            language: settings.language,
            vocabulary: settings.vocabulary,
            vocabularySupport: spec.vocabularySupport,
            unloadIdleMinutes: settings.unloadIdleMinutes
        ) { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .failure(let error):
                if isGhost {
                    // Fail closed in Ghost chats — never silently upload audio to cloud ASR
                    // when the local Metal GGUF engine errors out.
                    DispatchQueue.main.async {
                        self.cancelTranscribeWatchdog()
                        self.state = .idle
                        self.dictating = false
                        let msg = "Ghost chat: on-device transcription failed — cloud fallback blocked (\(error.localizedDescription))"
                        self.status = msg
                        self.postVoiceState("idle", error: msg)
                        self.hud.update(mode: .notice(msg, isError: true), position: settings.indicatorPosition, anchorWindow: self.hostWindow)
                    }
                    return
                }
                // Automatic resilience: if local GGUF fails (e.g. corrupt model), try Digby Cloud ASR
                // with the already-captured PCM samples so the user never loses what they spoke!
                self.transcribeViaDigbyCloud(
                    pcm16k: samples,
                    settings: settings,
                    shouldAutoSend: shouldAutoSend,
                    target: target,
                    fromBridge: fromBridge,
                    ghost: false,
                    chatId: ghostChatId,
                    fallbackError: error.localizedDescription
                )

            case .success(let output):
                self.handleTranscribedRawText(
                    output.text,
                    modelName: modelName,
                    durationMs: output.elapsedMs,
                    shouldAutoSend: shouldAutoSend,
                    target: target,
                    fromBridge: fromBridge,
                    settings: settings
                )
            }
        }
    }

    private func finishCloudASRRecording(send: Bool) {
        guard state == .recording else { return }
        state = .transcribing
        armTranscribeWatchdog()
        stopping = true
        usingCloudASR = false
        stopAudioEngineAndTimers()
        playSound(start: false)

        let samples = captureSession.stop()
        let settings = VoiceSettingsStore.shared.settings
        let target = activeTarget
        let fromBridge = initiatedFromComposerBridge

        guard samples.count > 1600 else {
            cancelTranscribeWatchdog()
            state = .idle
            dictating = false
            status = "No speech detected"
            postVoiceState("idle")
            hud.update(mode: .notice("No speech detected", isError: false), position: settings.indicatorPosition, anchorWindow: hostWindow)
            return
        }

        status = "Transcribing…"
        postVoiceState("transcribing")
        hud.update(mode: .transcribing(badge: "Digby"), position: settings.indicatorPosition, anchorWindow: hostWindow)

        let shouldAutoSend = send && !dictating && target.isDigbyMainChat && !fromBridge
        transcribeViaDigbyCloud(
            pcm16k: samples,
            settings: settings,
            shouldAutoSend: shouldAutoSend,
            target: target,
            fromBridge: fromBridge,
            ghost: recordingGhostMode,
            chatId: recordingGhostChatId,
            fallbackError: nil
        )
    }

    /// Encode 16 kHz mono Float32 PCM into a standard 16-bit signed LE WAV buffer and
    /// submit to Digby (`POST https://digby.ai/api/digby/transcribe`).
    /// When `ghost == true`, sets `ghost: true` + `cleanup: false` + `chatId` so the
    /// server enforces its self-hosted STT invariant (`409 GHOST_SPEECH_REFUSED`).
    private func transcribeViaDigbyCloud(
        pcm16k: [Float],
        settings: VoiceSettingsData,
        shouldAutoSend: Bool,
        target: DictationTarget,
        fromBridge: Bool,
        ghost: Bool,
        chatId: String?,
        fallbackError: String?
    ) {
        let wavData = Self.encodeWav16kMonoPCM(pcm16k)
        let b64 = wavData.base64EncodedString()
        let t0 = CFAbsoluteTimeGetCurrent()

        let fail: (String) -> Void = { [weak self] msg in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.cancelTranscribeWatchdog()
                self.state = .idle
                self.dictating = false
                self.status = msg
                self.postVoiceState("idle", error: msg)
                self.hud.update(mode: .notice(msg, isError: true), position: settings.indicatorPosition, anchorWindow: self.hostWindow)
            }
        }

        let performRequest: (String?) -> Void = { [weak self] token in
            guard let self = self else { return }
            guard let tok = token, !tok.isEmpty else {
                fail(fallbackError ?? "Sign in to Digby or download a Digby Voice model in Voice → Dictation Settings.")
                return
            }
            let url = DigbyServerConfig.shared.transcribeURL
            var req = URLRequest(url: url, timeoutInterval: 25)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization")
            var payload: [String: Any] = [
                "audio": b64,
                "mimeType": "audio/wav",
                "filename": "recording.wav",
            ]
            if ghost {
                payload["ghost"] = true
                payload["cleanup"] = false
                if let cid = chatId, !cid.isEmpty {
                    payload["chatId"] = cid
                }
            }
            guard let body = try? JSONSerialization.data(withJSONObject: payload) else {
                fail("Couldn't encode audio for transcription")
                return
            }
            req.httpBody = body

            URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
                guard let self = self else { return }
                if let error = error {
                    fail(fallbackError ?? "Transcription failed: \(error.localizedDescription)")
                    return
                }
                let httpStatus = (response as? HTTPURLResponse)?.statusCode ?? 0
                if httpStatus == 401 {
                    // Refresh the short-lived 15m access token via the WKWebView session cookie once.
                    DispatchQueue.main.async {
                        self.refreshWebViewTokenAndRetryTranscribe(
                            payloadBody: body,
                            t0: t0,
                            settings: settings,
                            shouldAutoSend: shouldAutoSend,
                            target: target,
                            fromBridge: fromBridge,
                            fail: fail
                        )
                    }
                    return
                }
                if httpStatus == 409 {
                    fail("Ghost chat voice requires an on-device Digby Voice model or self-hosted speech-to-text.")
                    return
                }
                guard httpStatus >= 200 && httpStatus < 300, let data = data else {
                    fail(fallbackError ?? "Transcription failed (HTTP \(httpStatus))")
                    return
                }
                let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                let rawText = (json?["text"] as? String)
                    ?? ((json?["data"] as? [String: Any])?["text"] as? String)
                    ?? ""
                let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
                DispatchQueue.main.async {
                    self.handleTranscribedRawText(
                        rawText,
                        modelName: "Digby Cloud Voice",
                        durationMs: elapsedMs,
                        shouldAutoSend: shouldAutoSend,
                        target: target,
                        fromBridge: fromBridge,
                        settings: settings
                    )
                }
            }.resume()
        }

        if let provider = authTokenProvider {
            provider(performRequest)
        } else {
            performRequest(nil)
        }
    }

    private func refreshWebViewTokenAndRetryTranscribe(
        payloadBody: Data,
        t0: CFAbsoluteTime,
        settings: VoiceSettingsData,
        shouldAutoSend: Bool,
        target: DictationTarget,
        fromBridge: Bool,
        fail: @escaping (String) -> Void
    ) {
        guard let webView = webView else {
            fail("Session expired — please sign in to Digby and try again.")
            return
        }
        let js = """
        fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' })
          .then(r => r.ok ? r.json() : null)
          .then(j => {
            const tok = j && j.data && j.data.accessToken;
            if (tok) { try { localStorage.setItem('accessToken', tok); } catch (_) {} }
            return tok || '';
          })
          .catch(() => '');
        """
        webView.evaluateJavaScript(js) { [weak self] _, _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                guard let self = self else { return }
                self.webView?.evaluateJavaScript("localStorage.getItem('accessToken') || ''") { [weak self] val, _ in
                    guard let self = self else { return }
                    guard let freshTok = val as? String, !freshTok.isEmpty else {
                        fail("Session expired — please sign in to Digby and try again.")
                        return
                    }
                    let url = DigbyServerConfig.shared.transcribeURL
                    var retryReq = URLRequest(url: url, timeoutInterval: 25)
                    retryReq.httpMethod = "POST"
                    retryReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
                    retryReq.setValue("Bearer \(freshTok)", forHTTPHeaderField: "Authorization")
                    retryReq.httpBody = payloadBody
                    URLSession.shared.dataTask(with: retryReq) { [weak self] data, response, error in
                        guard let self = self else { return }
                        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                        if code == 409 {
                            fail("Ghost chat voice requires an on-device Digby Voice model or self-hosted speech-to-text.")
                            return
                        }
                        guard error == nil, code >= 200 && code < 300, let data = data else {
                            fail("Transcription failed (HTTP \(code))")
                            return
                        }
                        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                        let rawText = (json?["text"] as? String)
                            ?? ((json?["data"] as? [String: Any])?["text"] as? String)
                            ?? ""
                        let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
                        DispatchQueue.main.async {
                            self.handleTranscribedRawText(
                                rawText,
                                modelName: "Digby Cloud Voice",
                                durationMs: elapsedMs,
                                shouldAutoSend: shouldAutoSend,
                                target: target,
                                fromBridge: fromBridge,
                                settings: settings
                            )
                        }
                    }.resume()
                }
            }
        }
    }

    private func handleTranscribedRawText(
        _ rawInput: String,
        modelName: String,
        durationMs: Int,
        shouldAutoSend: Bool,
        target: DictationTarget,
        fromBridge: Bool,
        settings: VoiceSettingsData
    ) {
        guard state == .transcribing else { return }
        let raw = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else {
            cancelTranscribeWatchdog()
            state = .idle
            dictating = false
            status = "No speech detected"
            postVoiceState("idle")
            hud.update(mode: .notice("No speech detected", isError: false), position: settings.indicatorPosition, anchorWindow: hostWindow)
            return
        }

        if settings.appleIntelligenceCleanup && AppleIntelligenceCleaner.isAvailable {
            hud.update(mode: .cleaning, position: settings.indicatorPosition, anchorWindow: hostWindow)
        }

        TranscriptCorrectionPipeline.process(rawText: raw, settings: settings) { [weak self] corrected in
            guard let self = self else { return }
            self.cancelTranscribeWatchdog()
            let finalText = corrected.text.trimmingCharacters(in: .whitespacesAndNewlines)
            self.dictating = false

            guard !finalText.isEmpty else {
                self.state = .idle
                self.status = "No speech detected"
                self.postVoiceState("idle")
                self.hud.update(mode: .hidden, position: settings.indicatorPosition, anchorWindow: self.hostWindow)
                return
            }

            if fromBridge {
                self.completeDelivery(
                    raw: raw,
                    finalText: finalText,
                    modelName: modelName,
                    appliedSteps: corrected.appliedSteps,
                    durationMs: durationMs,
                    autoSend: false,
                    replaceWholeField: false,
                    replaceSelection: false,
                    target: target,
                    settings: settings
                )
            } else {
                self.routeFinalizedTranscript(
                    raw: raw,
                    cleanedText: finalText,
                    modelName: modelName,
                    appliedSteps: corrected.appliedSteps,
                    durationMs: durationMs,
                    shouldAutoSend: shouldAutoSend,
                    target: target,
                    settings: settings
                )
            }
        }
    }

    private func armTranscribeWatchdog() {
        cancelTranscribeWatchdog()
        transcribeStartedAt = Date()
        transcribeWatchdog = Timer.scheduledTimer(withTimeInterval: 28, repeats: false) { [weak self] _ in
            guard let self = self, self.state == .transcribing || self.state == .rewriting else { return }
            self.resetStuckTranscription(message: "Transcription timed out — please try again")
        }
    }

    private func cancelTranscribeWatchdog() {
        transcribeWatchdog?.invalidate()
        transcribeWatchdog = nil
        transcribeStartedAt = nil
    }

    private func resetStuckTranscription(message: String) {
        cancelTranscribeWatchdog()
        state = .idle
        dictating = false
        usingLocalGGUF = false
        usingCloudASR = false
        initiatedFromComposerBridge = false
        recordingGhostMode = false
        recordingGhostChatId = nil
        status = message
        postVoiceState("idle", error: message)
        hud.update(mode: .notice(message, isError: true), position: VoiceSettingsStore.shared.settings.indicatorPosition, anchorWindow: hostWindow)
    }

    /// Encode 16 kHz mono Float32 PCM samples into a compact 16-bit PCM WAV buffer.
    static func encodeWav16kMonoPCM(_ samples: [Float]) -> Data {
        let sampleRate: UInt32 = 16_000
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let dataSize = UInt32(samples.count * 2)
        let riffSize = UInt32(36) + dataSize
        let byteRate = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign = channels * (bitsPerSample / 8)

        var data = Data(capacity: 44 + Int(dataSize))
        func appendLE<T: FixedWidthInteger>(_ val: T) {
            var le = val.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        data.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // "RIFF"
        appendLE(riffSize)
        data.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // "WAVE"
        data.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // "fmt "
        appendLE(UInt32(16))
        appendLE(UInt16(1)) // PCM
        appendLE(channels)
        appendLE(sampleRate)
        appendLE(byteRate)
        appendLE(blockAlign)
        appendLE(bitsPerSample)
        data.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // "data"
        appendLE(dataSize)

        for s in samples {
            let clamped = s.isFinite ? max(-1.0, min(1.0, s)) : 0.0
            let int16Val = Int16(clamped * 32767.0)
            appendLE(int16Val)
        }
        return data
    }

    // MARK: - Recording Path B: Built-in Apple Speech Fallback (with 9255c3f0 segmentation)

    @discardableResult
    private func startRecording() -> Bool {
        guard state == .idle else { return false }
        guard let recognizer = recognizer, recognizer.isAvailable else {
            status = "Speech recognizer unavailable — download a Digby Voice model in Voice Settings"
            return false
        }
        usingLocalGGUF = false
        cancelFinalizeTimer()
        sealedText = ""
        liveSegment = ""
        ringTail = ""
        stoppingForSend = false
        stopping = false

        let settings = VoiceSettingsStore.shared.settings
        let engine = AVAudioEngine()
        configureInputDevice(on: engine, settings: settings)

        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        // Ghost chats strictly require on-device recognition (never send Ghost audio
        // to Apple's servers); non-ghost chats prefer on-device without failing if
        // the OS asset isn't downloaded yet.
        if recordingGhostMode {
            guard recognizer.supportsOnDeviceRecognition else {
                status = "Ghost chat voice stays local — download a Digby Voice model in Dictation Settings."
                return false
            }
            req.requiresOnDeviceRecognition = true
        } else if recognizer.supportsOnDeviceRecognition {
            req.requiresOnDeviceRecognition = false
        }

        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.channelCount > 0 && format.sampleRate > 0 else {
            status = "No active microphone input detected"
            return false
        }

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self = self else { return }
            self.ringLock.lock()
            self.audioRing.append(buffer)
            let dur = Double(buffer.frameLength) / buffer.format.sampleRate
            if dur.isFinite && dur > 0 { self.audioRingDuration += dur }
            while (self.audioRingDuration > Self.audioRingSeconds || self.audioRing.count > 200)
                && self.audioRing.count > 1 {
                let dropped = self.audioRing.removeFirst()
                let dropDur = Double(dropped.frameLength) / dropped.format.sampleRate
                if dropDur.isFinite && dropDur > 0 { self.audioRingDuration -= dropDur }
            }
            self.ringLock.unlock()
            self.request?.append(buffer)

            if let chan = buffer.floatChannelData?[0], buffer.frameLength > 0 {
                let n = Int(buffer.frameLength)
                var sumSq: Float = 0
                for i in 0..<n { sumSq += chan[i] * chan[i] }
                let rms = sqrt(sumSq / Float(n))
                DispatchQueue.main.async { self.hud.pushLevel(rms) }
            }
        }

        do {
            try engine.start()
        } catch {
            status = "Couldn't start the microphone"
            inputNode.removeTap(onBus: 0)
            return false
        }

        audioEngine = engine
        request = req
        task = recognizer.recognitionTask(with: req) { [weak self] result, error in
            guard let self = self else { return }
            if let result = result {
                let text = result.bestTranscription.formattedString
                DispatchQueue.main.async {
                    guard self.request === req else { return }
                    self.absorbTranscript(text, finalized: result.isFinal)
                    guard result.isFinal, self.state == .recording else { return }
                    if self.stoppingForSend {
                        self.finishRecording(send: true)
                    } else if !self.stopping {
                        self.rotateSegment()
                    } else if self.dictating {
                        // Dictation stop received final result immediately — don't stall for finalizeGrace!
                        self.finishRecording(send: false)
                    }
                }
                return
            }
            if let error = error {
                DispatchQueue.main.async {
                    guard self.request === req else { return }
                    let text = self.fullTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
                    if self.stopping {
                        // Stop already requested — finish immediately instead of stalling 4s for finalizeGrace.
                        self.finishRecording(send: self.stoppingForSend)
                        return
                    }
                    if text.isEmpty {
                        self.status = "Speech error: \(error.localizedDescription)"
                    }
                    self.finishRecording(send: false)
                }
            }
        }
        state = .recording
        recordingStartTime = Date()
        playSound(start: true)

        rotationTimer?.invalidate()
        rotationTimer = Timer.scheduledTimer(withTimeInterval: Self.segmentSeconds, repeats: true) { [weak self] _ in
            self?.rotateSegment()
        }
        status = "● Listening…"
        hud.update(mode: .recording(badge: currentHUDBadge(), elapsedSec: 0), position: settings.indicatorPosition, anchorWindow: hostWindow)

        hudTimer?.invalidate()
        hudTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            guard let self = self, self.state == .recording, let t0 = self.recordingStartTime else { return }
            let elapsed = Int(Date().timeIntervalSince(t0))
            self.hud.update(
                mode: .recording(badge: self.currentHUDBadge(), elapsedSec: elapsed),
                position: VoiceSettingsStore.shared.settings.indicatorPosition,
                anchorWindow: self.hostWindow
            )
        }
        return true
    }

    // MARK: - Long-utterance segmentation (ticket 9255c3f0 — Apple Speech fallback)

    private func rotateSegment() {
        guard state == .recording, !stopping else { return }
        sealedText = fullTranscript
        liveSegment = ""
        ringTail = Self.ringWords(of: sealedText)
        ringLock.lock()
        let pending = audioRing
        audioRing = []
        audioRingDuration = 0
        ringLock.unlock()
        let oldRequest = request
        let oldTask = task
        oldRequest?.endAudio()
        oldTask?.finish()
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        if recordingGhostMode {
            req.requiresOnDeviceRecognition = true
        } else if let recognizer = recognizer, recognizer.supportsOnDeviceRecognition {
            req.requiresOnDeviceRecognition = false
        }
        request = req
        for buffer in pending { req.append(buffer) }
        task = recognizer?.recognitionTask(with: req) { [weak self] result, error in
            guard let self = self else { return }
            if let result = result {
                let text = result.bestTranscription.formattedString
                DispatchQueue.main.async {
                    guard self.request === req else { return }
                    self.absorbTranscript(text, finalized: result.isFinal)
                    guard result.isFinal, self.state == .recording, !self.stopping else { return }
                    self.rotateSegment()
                }
            }
            if error != nil {
                DispatchQueue.main.async {
                    guard self.request === req, !self.stopping else { return }
                    self.finishRecording(send: self.stoppingForSend)
                }
            }
        }
    }

    static func mergeSegment(_ prevLive: String, _ liveText: String) -> String {
        let trimmed = liveText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return prevLive }
        let prevWords = prevLive.split(separator: " ", omittingEmptySubsequences: false)
        let newWords = trimmed.split(separator: " ", omittingEmptySubsequences: false)
        var overlap = 0
        if !prevWords.isEmpty {
            let maxOverlap = min(prevWords.count, newWords.count)
            scan: for length in stride(from: maxOverlap, through: 1, by: -1) {
                var i = 0
                while i < length,
                      newWords[i].lowercased()
                          == prevWords[prevWords.count - length + i].lowercased() {
                    i += 1
                }
                if i == length { overlap = length; break scan }
            }
        }
        let fresh = newWords.dropFirst(overlap).joined(separator: " ")
        if overlap > 0 {
            return fresh.isEmpty ? prevLive : prevLive + " " + fresh
        }
        return fresh
    }

    static func freshTail(_ baseline: String, _ liveText: String) -> String {
        let trimmed = liveText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "" }
        let merged = mergeSegment(baseline, trimmed)
        if merged == baseline { return "" }
        if merged.hasPrefix(baseline + " ") {
            return String(merged.dropFirst(baseline.count + 1))
        }
        return merged
    }

    static func ringWords(of text: String, maxWords: Int = 10) -> String {
        let words = text.split(separator: " ")
        guard words.count > maxWords else { return text.trimmingCharacters(in: .whitespacesAndNewlines) }
        return words.suffix(maxWords).joined(separator: " ")
    }

    private func absorbTranscript(_ liveText: String, finalized: Bool) {
        liveSegment = mergeLive(liveText)
        if finalized {
            sealedText = fullTranscript
            liveSegment = ""
        }
        let words = fullTranscript.split(separator: " ").count
        status = words == 0 ? "● Listening…" : "● \(words) words"
    }

    private func mergeLive(_ liveText: String) -> String {
        let fresh = Self.freshTail(ringTail, liveText)
        if fresh.isEmpty && !liveText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return liveSegment
        }
        return Self.mergeSegment(liveSegment, fresh)
    }

    private func stopRecording(send: Bool) {
        guard state == .recording else { return }
        if usingLocalGGUF {
            finishLocalGGUFRecording(send: send)
            return
        }
        if usingCloudASR {
            finishCloudASRRecording(send: send)
            return
        }
        stoppingForSend = send
        stopping = true
        stopAudioEngineAndTimers()
        playSound(start: false)
        ringLock.lock()
        audioRing = []
        audioRingDuration = 0
        ringLock.unlock()
        request?.endAudio()
        status = "Transcribing…"
        hud.update(mode: .transcribing(badge: "Digby"), position: VoiceSettingsStore.shared.settings.indicatorPosition, anchorWindow: hostWindow)
        cancelFinalizeTimer()
        finalizeTimer = Timer.scheduledTimer(withTimeInterval: Self.finalizeGrace, repeats: false) { [weak self] _ in
            self?.finishRecording(send: send)
        }
    }

    /// Terminal recording path (Apple Speech fallback) — tears down audio + task exactly once.
    private func finishRecording(send: Bool) {
        guard state == .recording else { return }
        state = .transcribing
        stopping = true
        stopAudioEngineAndTimers()
        ringLock.lock()
        audioRing = []
        audioRingDuration = 0
        ringLock.unlock()
        request?.endAudio()
        request = nil
        task?.cancel()
        task = nil

        let raw = fullTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        sealedText = ""
        liveSegment = ""
        let settings = VoiceSettingsStore.shared.settings
        let wasDictating = dictating
        let target = activeTarget
        let fromBridge = initiatedFromComposerBridge
        dictating = false

        guard !raw.isEmpty else {
            state = .idle
            let msg = status.hasPrefix("Speech error:") ? status : "No speech detected"
            status = msg
            postVoiceState("idle", error: msg.hasPrefix("Speech error:") ? msg : nil)
            hud.update(mode: .notice(msg, isError: msg.hasPrefix("Speech error:")), position: settings.indicatorPosition, anchorWindow: hostWindow)
            return
        }

        let shouldAutoSend = send && !wasDictating && target.isDigbyMainChat && !fromBridge
        TranscriptCorrectionPipeline.process(rawText: raw, settings: settings) { [weak self] corrected in
            guard let self = self else { return }
            let finalText = corrected.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !finalText.isEmpty else {
                self.state = .idle
                self.postVoiceState("idle")
                self.hud.update(mode: .hidden, position: settings.indicatorPosition, anchorWindow: self.hostWindow)
                return
            }
            if fromBridge {
                self.completeDelivery(
                    raw: raw,
                    finalText: finalText,
                    modelName: "Digby Voice",
                    appliedSteps: corrected.appliedSteps,
                    durationMs: 0,
                    autoSend: false,
                    replaceWholeField: false,
                    replaceSelection: false,
                    target: target,
                    settings: settings
                )
            } else {
                self.routeFinalizedTranscript(
                    raw: raw,
                    cleanedText: finalText,
                    modelName: "Digby Voice",
                    appliedSteps: corrected.appliedSteps,
                    durationMs: 0,
                    shouldAutoSend: shouldAutoSend,
                    target: target,
                    settings: settings
                )
            }
        }
    }

    private func stopAudioEngineAndTimers() {
        cancelFinalizeTimer()
        rotationTimer?.invalidate()
        rotationTimer = nil
        hudTimer?.invalidate()
        hudTimer = nil
        audioEngine?.stop()
        audioEngine?.inputNode.removeTap(onBus: 0)
        audioEngine = nil
    }

    private func cancelFinalizeTimer() {
        finalizeTimer?.invalidate()
        finalizeTimer = nil
    }

    private func currentHUDBadge() -> String {
        if activeTarget.hasSelection {
            return "Digby · Selection"
        }
        if !activeTarget.isDigbyMainChat {
            let app = activeTarget.appName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !app.isEmpty && app != "Digby" {
                let clipped = app.count > 14 ? String(app.prefix(13)) + "…" : app
                return "Digby · \(clipped)"
            }
        }
        return "Digby"
    }

    private func historyModelName(_ name: String) -> String {
        let lower = name.lowercased()
        if lower.contains("digby") || lower.contains("parakeet") {
            return "Digby Voice"
        }
        return name
    }

    // MARK: - Voice Command Classification, Rewriting & Universal Delivery

    private func routeFinalizedTranscript(
        raw: String,
        cleanedText: String,
        modelName: String,
        appliedSteps: [String],
        durationMs: Int,
        shouldAutoSend: Bool,
        target: DictationTarget,
        settings: VoiceSettingsData
    ) {
        let action = VoiceCommandClassifier.classify(
            transcript: cleanedText,
            target: target,
            settings: settings
        )

        switch action {
        case .dictate(let text):
            completeDelivery(
                raw: raw,
                finalText: text,
                modelName: modelName,
                appliedSteps: appliedSteps,
                durationMs: durationMs,
                autoSend: shouldAutoSend,
                replaceWholeField: false,
                replaceSelection: false,
                target: target,
                settings: settings
            )

        case .needsSelectionProbe(let instruction, let wakeTriggered):
            SystemDictation.probeSelectionViaCopy(target: target) { [weak self] probed in
                guard let self = self else { return }
                let resolved = VoiceCommandClassifier.resolveAfterProbe(
                    instruction: instruction,
                    wakeTriggered: wakeTriggered,
                    originalTranscript: cleanedText,
                    probedSelection: probed,
                    target: target
                )
                self.executeResolvedAction(
                    resolved,
                    raw: raw,
                    modelName: modelName,
                    appliedSteps: appliedSteps,
                    durationMs: durationMs,
                    shouldAutoSend: shouldAutoSend,
                    target: target,
                    settings: settings
                )
            }

        default:
            executeResolvedAction(
                action,
                raw: raw,
                modelName: modelName,
                appliedSteps: appliedSteps,
                durationMs: durationMs,
                shouldAutoSend: shouldAutoSend,
                target: target,
                settings: settings
            )
        }
    }

    private func executeResolvedAction(
        _ action: VoiceAction,
        raw: String,
        modelName: String,
        appliedSteps: [String],
        durationMs: Int,
        shouldAutoSend: Bool,
        target: DictationTarget,
        settings: VoiceSettingsData
    ) {
        switch action {
        case .dictate(let text):
            completeDelivery(
                raw: raw,
                finalText: text,
                modelName: modelName,
                appliedSteps: appliedSteps,
                durationMs: durationMs,
                autoSend: shouldAutoSend,
                replaceWholeField: false,
                replaceSelection: false,
                target: target,
                settings: settings
            )

        case .rewriteSelection(let instruction, let sourceText):
            runVoiceRewrite(
                instruction: instruction,
                sourceText: sourceText,
                replaceWholeField: false,
                replaceSelection: true,
                raw: raw,
                modelName: modelName,
                appliedSteps: appliedSteps,
                durationMs: durationMs,
                target: target,
                settings: settings
            )

        case .rewriteField(let instruction, let sourceText):
            runVoiceRewrite(
                instruction: instruction,
                sourceText: sourceText,
                replaceWholeField: true,
                replaceSelection: false,
                raw: raw,
                modelName: modelName,
                appliedSteps: appliedSteps,
                durationMs: durationMs,
                target: target,
                settings: settings
            )

        case .generate(let instruction):
            runVoiceRewrite(
                instruction: instruction,
                sourceText: nil,
                replaceWholeField: false,
                replaceSelection: false,
                raw: raw,
                modelName: modelName,
                appliedSteps: appliedSteps,
                durationMs: durationMs,
                target: target,
                settings: settings
            )

        case .needsSelectionProbe:
            completeDelivery(
                raw: raw,
                finalText: raw,
                modelName: modelName,
                appliedSteps: appliedSteps,
                durationMs: durationMs,
                autoSend: shouldAutoSend,
                replaceWholeField: false,
                replaceSelection: false,
                target: target,
                settings: settings
            )
        }
    }

    private func runVoiceRewrite(
        instruction: String,
        sourceText: String?,
        replaceWholeField: Bool,
        replaceSelection: Bool,
        raw: String,
        modelName: String,
        appliedSteps: [String],
        durationMs: Int,
        target: DictationTarget,
        settings: VoiceSettingsData
    ) {
        state = .rewriting
        status = "Rewriting…"
        postVoiceState("transcribing")
        hud.update(mode: .rewriting(badge: "Digby"), position: settings.indicatorPosition, anchorWindow: hostWindow)

        let isGhost = recordingGhostMode
        let invoke: (String?) -> Void = { [weak self] token in
            guard let self = self else { return }
            VoiceCommandRewriter.shared.execute(
                instruction: instruction,
                selectedText: sourceText,
                appName: target.appName,
                settings: settings,
                authToken: isGhost ? nil : token,
                ghost: isGhost
            ) { [weak self] result in
                guard let self = self else { return }
                switch result {
                case .success(let out):
                    self.completeDelivery(
                        raw: raw,
                        finalText: out.text,
                        modelName: modelName,
                        appliedSteps: appliedSteps + [out.engineLabel],
                        durationMs: durationMs,
                        autoSend: false,
                        replaceWholeField: replaceWholeField,
                        replaceSelection: replaceSelection,
                        target: target,
                        settings: settings
                    )
                case .failure(let error):
                    self.state = .idle
                    let msg = error.localizedDescription
                    self.status = msg
                    self.postVoiceState("idle", error: msg)
                    self.hud.update(mode: .notice(msg, isError: true), position: settings.indicatorPosition, anchorWindow: self.hostWindow)
                }
            }
        }

        if let provider = authTokenProvider {
            provider(invoke)
        } else {
            invoke(nil)
        }
    }

    private func completeDelivery(
        raw: String,
        finalText: String,
        modelName: String,
        appliedSteps: [String],
        durationMs: Int,
        autoSend: Bool,
        replaceWholeField: Bool,
        replaceSelection: Bool,
        target: DictationTarget,
        settings: VoiceSettingsData
    ) {
        state = .idle
        let wasGhost = recordingGhostMode
        recordingGhostMode = false
        recordingGhostChatId = nil
        if !wasGhost {
            VoiceSettingsStore.shared.recordHistory(
                modelName: modelName,
                rawText: raw,
                finalText: finalText,
                cleanupApplied: appliedSteps,
                durationMs: durationMs
            )
        }
        postVoiceState("idle")

        if target.isDigbyMainChat {
            hud.update(mode: .hidden, position: settings.indicatorPosition, anchorWindow: hostWindow)
            if replaceSelection || replaceWholeField {
                replaceInComposer(finalText, replaceWholeField: replaceWholeField)
            } else {
                deliverTranscript(finalText, autoSend: autoSend)
            }
            return
        }

        // System-wide cursor insertion into ANY macOS app (or Digby's Sidebar Browser)
        SystemDictation.insertTextAtCursor(finalText, target: target, replaceWholeField: replaceWholeField) { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .pasted:
                self.status = "Inserted into \(target.appName)"
                self.hud.update(mode: .hidden, position: settings.indicatorPosition, anchorWindow: self.hostWindow)
            case .copiedNeedsAccessibility:
                self.status = "Copied — enable Accessibility to auto-paste"
                self.hud.update(
                    mode: .notice("Copied — enable Accessibility in Settings to auto-paste", isError: false),
                    position: settings.indicatorPosition,
                    anchorWindow: self.hostWindow
                )
            case .failed(let msg):
                self.status = msg
                self.hud.update(
                    mode: .notice(msg, isError: true),
                    position: settings.indicatorPosition,
                    anchorWindow: self.hostWindow
                )
            }
        }
    }

    // MARK: - Composer Delivery (JS Bridge into Web App)

    private func deliverTranscript(_ text: String, autoSend: Bool) {
        if autoSend {
            submitToChat(text)
        } else {
            status = "Dictated \(text.split(separator: " ").count) words"
            insertIntoComposer(text)
        }
    }

    /// Replace the highlighted selection (or whole draft) inside Digby's composer.
    private func replaceInComposer(_ text: String, replaceWholeField: Bool) {
        guard let webView = webView else { return }
        let literal = jsStringLiteral(text)
        let js = """
        (function() {
          const active = document.activeElement;
          const tas = [...document.querySelectorAll('textarea')]
            .filter(e => {
              if (e.disabled || e.readOnly) return false;
              const r = e.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
          const el = (active && active.tagName === 'TEXTAREA' && tas.includes(active)) ? active : tas[tas.length - 1];
          if (!el) return { ok: false };
          el.focus();
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype, 'value').set;
          const cur = el.value || '';
          const s = \(replaceWholeField ? "0" : "(el.selectionStart ?? 0)");
          const e = \(replaceWholeField ? "cur.length" : "(el.selectionEnd ?? cur.length)");
          const next = cur.slice(0, s) + \(literal) + cur.slice(e);
          setter.call(el, next);
          const caret = s + (\(literal)).length;
          try { el.setSelectionRange(caret, caret); } catch (_) {}
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return { ok: true };
        })()
        """
        webView.evaluateJavaScript(js) { [weak self] result, error in
            guard let self = self else { return }
            let ok = (result as? [String: Any])?["ok"] as? Bool ?? false
            self.status = (error != nil || !ok) ? "Voice ready" : "Rewritten in Digby"
        }
    }

    private func jsStringLiteral(_ s: String) -> String {
        var out = ""
        for u in s.unicodeScalars {
            switch u {
            case "\\": out += "\\\\"
            case "'": out += "\\'"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\u{2028}": out += "\\u2028"
            case "\u{2029}": out += "\\u2029"
            default:
                if u.value < 0x20 {
                    out += String(format: "\\u%04x", u.value)
                } else {
                    out.unicodeScalars.append(u)
                }
            }
        }
        return "'\(out)'"
    }

    /// Dictation delivery: first dispatch `digby:voice-transcript` so
    /// `useVoiceComposer` inserts cleanly through React's `composerRef.setValue`;
    /// if no React handler prevented default (e.g. older page), fall back to the
    /// native textarea setter + input event.
    private func insertIntoComposer(_ text: String) {
        guard let webView = webView else { return }
        let literal = jsStringLiteral(text)
        let insert = """
        (function() {
          const ev = new CustomEvent('digby:voice-transcript', {
            detail: { text: \(literal), autoSend: false },
            cancelable: true
          });
          const handled = !window.dispatchEvent(ev);
          if (handled) return { ok: true, via: 'event' };
          const active = document.activeElement;
          const tas = [...document.querySelectorAll('textarea')]
            .filter(e => {
              if (e.disabled || e.readOnly) return false;
              const r = e.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
          const el = (active && active.tagName === 'TEXTAREA' && tas.includes(active)) ? active : tas[tas.length - 1];
          if (!el) return { ok: false, reason: 'no-textarea' };
          el.focus();
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype, 'value').set;
          const cur = el.value || '';
          setter.call(el, cur ? cur + ' ' + \(literal) : \(literal));
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return { ok: true, via: 'dom' };
        })()
        """
        webView.evaluateJavaScript(insert) { [weak self] result, error in
            guard let self = self else { return }
            let ok = (result as? [String: Any])?["ok"] as? Bool ?? false
            self.status = (error != nil || !ok)
                ? "Couldn't reach the composer — click into a chat and retry"
                : "Voice ready"
        }
    }

    private func submitToChat(_ text: String) {
        guard let webView = webView else { return }
        status = "Sending voice message…"
        let literal = jsStringLiteral(text)
        let insertAndSend = """
        (function() {
          const tas = [...document.querySelectorAll('textarea')]
            .filter(e => e.offsetParent !== null && !e.disabled && !e.readOnly);
          const el = tas[tas.length - 1];
          if (!el) return { ok: false, reason: 'no-textarea' };
          el.focus();
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype, 'value').set;
          setter.call(el, \(literal));
          el.dispatchEvent(new Event('input', { bubbles: true }));
          setTimeout(() => {
            el.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Enter', code: 'Enter', metaKey: true,
              bubbles: true, cancelable: true,
            }));
          }, 50);
          return { ok: true };
        })()
        """
        webView.evaluateJavaScript(insertAndSend) { [weak self] result, error in
            guard let self = self else { return }
            let ok = (result as? [String: Any])?["ok"] as? Bool ?? false
            if error != nil || !ok {
                self.status = "Couldn't reach the composer — click into a chat and retry"
                self.state = .idle
                return
            }
            if self.speakReplies {
                self.state = .awaitingReply
                self.status = "Waiting for the reply…"
                self.armReplyWatcher()
            } else {
                self.state = .idle
                self.status = "Sent (voice replies off)"
            }
        }
    }

    // MARK: - TTS out (ride the web app's own Read-aloud)

    private func armReplyWatcher() {
        let watcher = """
        (function() {
          if (window.__digbyVoiceWatcher) return true;
          window.__digbyVoiceWatcher = true;
          const post = (ev, extra) => {
            try {
              window.webkit.messageHandlers.digby.postMessage(
                Object.assign({ type: 'voice', event: ev }, extra || {}));
            } catch (e) {}
          };
          const done = () => { window.__digbyVoiceWatcher = false; };
          const stopBtn = () => [...document.querySelectorAll('button[title]')]
            .find(b => /^stop (generating|the run)/i.test(b.title || ''));
          const readAloudBtns = () => [...document.querySelectorAll('button[title]')]
            .filter(b => /read aloud/i.test(b.title || ''));
          let phase = 'arm';
          let t0 = Date.now();
          const iv = setInterval(() => {
            if (!window.__digbyVoiceWatcher) { clearInterval(iv); return; }
            const now = Date.now();
            if (phase === 'arm') {
              if (stopBtn()) { phase = 'running'; }
              else if (now - t0 > 15000) {
                clearInterval(iv); done(); post('replyTimeout', { phase: 'arm' });
              }
            } else if (phase === 'running') {
              if (!stopBtn()) { phase = 'settle'; t0 = now; }
              else if (now - t0 > 240000) {
                clearInterval(iv); done(); post('replyTimeout', { phase: 'running' });
              }
            } else if (phase === 'settle') {
              if (stopBtn()) { phase = 'running'; return; }
              if (now - t0 > 1500) {
                clearInterval(iv); done();
                const btns = readAloudBtns();
                if (btns.length) { btns[btns.length - 1].click(); post('replyStarted'); }
                else post('replyFailed', { reason: 'no-read-aloud' });
              }
            }
          }, 400);
          return true;
        })()
        """
        webView?.evaluateJavaScript(watcher, completionHandler: nil)
    }

    private func cancelAwaitingReply() {
        state = .idle
        status = "Voice ready"
        webView?.evaluateJavaScript("window.__digbyVoiceWatcher = false;", completionHandler: nil)
    }

    // MARK: - Bridge events from the page

    func handleBridgeEvent(_ body: [String: Any]) {
        guard let event = body["event"] as? String else { return }
        switch event {
        case "dictate":
            if let ghostFlag = body["ghost"] as? Bool {
                activeGhostMode = ghostFlag
            }
            if let cid = body["chatId"] as? String {
                activeGhostChatId = cid.isEmpty ? nil : cid
            }
            toggleDictation()
        case "setGhostContext":
            activeGhostMode = (body["ghost"] as? Bool) == true
            if let cid = body["chatId"] as? String, !cid.isEmpty {
                activeGhostChatId = cid
            } else {
                activeGhostChatId = nil
            }
        case "cancel":
            cancelActiveRecording()
        case "openSettings":
            VoiceSettingsWindowController.shared.show()
        case "replyStarted":
            state = .idle
            status = "Speaking the reply…"
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                if self?.state == .idle { self?.status = "Voice ready" }
            }
        case "replyTimeout":
            state = .idle
            status = "Reply took too long — press the message's speaker icon"
        case "replyFailed":
            state = .idle
            status = "Reply ready — press the message's speaker icon to hear it"
        case "handsFreeStart":
            let ghost = (body["ghost"] as? Bool) == true
            let cid = (body["chatId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            startHandsFreeSession(chatId: cid, ghost: ghost)
        case "handsFreeStop":
            stopHandsFreeSession(notifyWeb: false)
        case "handsFreeSetChat":
            let cid = (body["chatId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            handsFreeLock.lock()
            handsFreeChatId = cid
            if let g = body["ghost"] as? Bool { handsFreeGhost = g }
            handsFreeLock.unlock()
        case "handsFreeSpeak":
            let text = (body["text"] as? String) ?? ""
            let voiceName = (body["voice"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let ghost = (body["ghost"] as? Bool) == true || handsFreeGhost || activeGhostMode
            let cid = (body["chatId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? handsFreeChatId
            speakViaNativeTTS(text: text, voice: voiceName, ghost: ghost, chatId: cid)
        case "handsFreeCancelSpeech":
            NativeTTSPlayer.shared.bargeInStop()
        case "handsFreeWebPlayback":
            let speaking = (body["speaking"] as? Bool) == true
            let isHeadphones = speaking ? AudioDeviceCatalog.isDefaultOutputHeadphones() : nil
            let now = ProcessInfo.processInfo.systemUptime
            handsFreeLock.lock()
            if let hp = isHeadphones {
                handsFreeOutputIsHeadphones = hp
            }
            if handsFreeWebSpeaking && !speaking {
                handsFreeWebStoppedUptime = now
            }
            handsFreeWebSpeaking = speaking
            handsFreeLock.unlock()
        default:
            break
        }
    }

    // MARK: - Unified Hands-Free Conversational Voice Engine (Phase 3)

    private func setupHandsFreeCallbacks() {
        handsFreeCapture.retainSamples = false
        handsFreeCapture.onSamples = { [weak self] samples, uptime in
            self?.processHandsFreeSamples(samples, uptime: uptime)
        }
        VoiceProcessingAECSession.shared.onSamples = { [weak self] samples, uptime in
            self?.processHandsFreeSamples(samples, uptime: uptime)
        }
        VoiceProcessingAECSession.shared.onWatchdogFallback = { [weak self] in
            self?.fallbackFromAECtoCaptureSession()
        }
        handsFreeStreamingSpeech.onCaptionUpdate = { [weak self] caption, _ in
            if let self = self {
                self.handsFreeLock.lock()
                self.handsFreeLiveInterimCaption = caption
                self.handsFreeLock.unlock()
            }
            DigbyLiveHUD.shared.setInterimTranscript(caption)
        }
        NativeTTSPlayer.shared.externalBufferScheduler = { buffer, onDone in
            VoiceProcessingAECSession.shared.scheduleTTSBuffer(buffer, onPlayedBack: onDone)
        }
        NativeTTSPlayer.shared.externalStopPlayback = {
            VoiceProcessingAECSession.shared.stopPlayback()
        }
        NativeTTSPlayer.shared.localNeuralFallbackProvider = { text, completion in
            LocalKokoroTTS.shared.synthesizeToWAV(text: text, completion: completion)
        }
        NativeTTSPlayer.shared.onPhaseChange = { [weak self] phase in
            guard let self = self else { return }
            let refreshedHeadphones = (phase == .speaking) ? AudioDeviceCatalog.isDefaultOutputHeadphones() : nil
            self.handsFreeLock.lock()
            let active = self.handsFreeActive
            let isOverlay = self.handsFreeLiveOverlayMode
            if let hp = refreshedHeadphones {
                self.handsFreeOutputIsHeadphones = hp
            }
            self.handsFreeLock.unlock()
            DigbyLiveHUD.shared.setSpeaking(phase == .speaking)
            if isOverlay {
                DispatchQueue.main.async { [weak self] in
                    let p: String = (phase == .speaking) ? "speaking" : (phase == .loading ? "thinking" : "listening")
                    self?.onLiveOverlayStateChange?(active, p)
                }
                return
            }
            guard active else { return }
            switch phase {
            case .loading:
                self.postHandsFreeEvent("speechLoading")
            case .speaking:
                self.postHandsFreeEvent("speaking")
            case .idle:
                break
            }
        }
        NativeTTSPlayer.shared.onFinished = { [weak self] playedAudio in
            guard let self = self else { return }
            self.handsFreeLock.lock()
            let active = self.handsFreeActive
            let isOverlay = self.handsFreeLiveOverlayMode
            self.handsFreeLock.unlock()
            DigbyLiveHUD.shared.setSpeaking(false)
            if isOverlay {
                DispatchQueue.main.async { [weak self] in
                    self?.onLiveOverlayStateChange?(active, active ? "listening" : "idle")
                }
                return
            }
            guard active else { return }
            self.postHandsFreeEvent(playedAudio ? "speechEnded" : "speechFailed")
        }
    }

    /// Start dedicated standalone Digby Live Overlay hands-free voice (routes straight
    /// to `onLiveOverlayUtterance` — NEVER creates or hijacks a web chat!).
    func startLiveOverlayVoice(ghost: Bool = false) {
        startHandsFreeInternal(chatId: nil, ghost: ghost, liveOverlay: true)
    }

    func stopLiveOverlayVoice() {
        handsFreeLock.lock()
        let wasOverlay = handsFreeLiveOverlayMode
        handsFreeLock.unlock()
        guard wasOverlay else { return }
        stopHandsFreeSession(notifyWeb: false)
    }

    func toggleLiveOverlayVoice(ghost: Bool = false) {
        if isLiveOverlayVoiceActive {
            stopLiveOverlayVoice()
        } else {
            startLiveOverlayVoice(ghost: ghost)
        }
    }

    /// Speak a crisp overlay reply via NativeTTSPlayer (with Ghost fail-closed offline fallback).
    func speakLiveOverlayReply(_ text: String, ghost: Bool = false) {
        speakViaNativeTTS(text: text, voice: nil, ghost: ghost, chatId: nil)
    }

    func startHandsFreeSession(chatId: String?, ghost: Bool) {
        startHandsFreeInternal(chatId: chatId, ghost: ghost, liveOverlay: false)
    }

    private func startHandsFreeInternal(chatId: String?, ghost: Bool, liveOverlay: Bool) {
        if state == .recording {
            cancelActiveRecording()
        }
        let settings = VoiceSettingsStore.shared.settings
        let isGhost = ghost || activeGhostMode
        let localModelURL = TranscribeEngine.shared.isLibraryAvailable
            ? ModelManager.shared.resolvedModelURL(for: settings)
            : nil

        // Fail closed in Ghost chats if no local model is installed and no self-hosted STT is guaranteed.
        if isGhost && localModelURL == nil {
            let msg = "Ghost hands-free requires an on-device Digby Voice model in Voice → Dictation Settings."
            status = msg
            if liveOverlay {
                DigbyLiveHUD.shared.pushReplyCapsule(text: msg)
                DigbyLiveHUD.shared.setMicListening(false)
                onLiveOverlayStateChange?(false, "idle")
            } else {
                postHandsFreeEvent("error", extra: ["kind": "mic-failed", "message": msg])
            }
            return
        }

        requestAuthorizations(requireSpeechRecognition: false) { [weak self] granted in
            guard let self = self else { return }
            guard granted else {
                if liveOverlay {
                    DigbyLiveHUD.shared.pushReplyCapsule(text: self.status)
                    DigbyLiveHUD.shared.setMicListening(false)
                    self.onLiveOverlayStateChange?(false, "idle")
                } else {
                    self.postHandsFreeEvent("error", extra: ["kind": "mic-denied", "message": self.status])
                }
                return
            }

            let isHeadphones = AudioDeviceCatalog.isDefaultOutputHeadphones()
            self.handsFreeLock.lock()
            self.handsFreeBoundary = SpeechBoundary()
            self.handsFreePreRoll.removeAll(keepingCapacity: true)
            self.handsFreePreRoll.reserveCapacity(5_120)
            self.handsFreeUtterancePCM.removeAll(keepingCapacity: true)
            self.handsFreeUtteranceStage = .idle
            self.handsFreeUtteranceEpoch &+= 1
            self.handsFreeOutputIsHeadphones = isHeadphones
            self.handsFreeWebSpeaking = false
            self.handsFreeWebStoppedUptime = 0
            self.handsFreeLiveInterimCaption = ""
            self.speculativeDispatched = false
            self.speculativeResultText = nil
            self.handsFreeChatId = chatId
            self.handsFreeGhost = isGhost
            self.handsFreeLiveOverlayMode = liveOverlay
            self.handsFreeActive = true
            self.handsFreeUsingAEC = false
            self.handsFreeLock.unlock()

            // Try opt-in VoiceProcessingIO hardware AEC when enabled for built-in speakers + mic;
            // otherwise use proven AVCaptureSession + speaker echo gating.
            var startedWithAEC = false
            if settings.speakerFullDuplexAEC, VoiceProcessingAECSession.shared.start(settings: settings) == nil {
                startedWithAEC = true
                self.handsFreeLock.lock()
                self.handsFreeUsingAEC = true
                self.handsFreeLock.unlock()
            }

            if !startedWithAEC, let err = self.handsFreeCapture.start(settings: settings) {
                self.handsFreeLock.lock()
                self.handsFreeActive = false
                self.handsFreeLiveOverlayMode = false
                self.handsFreeLock.unlock()
                self.status = err
                if liveOverlay {
                    DigbyLiveHUD.shared.pushReplyCapsule(text: err)
                    DigbyLiveHUD.shared.setMicListening(false)
                    self.onLiveOverlayStateChange?(false, "idle")
                } else {
                    self.postHandsFreeEvent("error", extra: ["kind": "mic-failed", "message": err])
                }
                return
            }

            _ = self.handsFreeStreamingSpeech.start()
            self.refreshRunningAppVocabularyCache()
            self.status = liveOverlay
                ? (startedWithAEC ? "Digby Live listening (AEC)…" : "Digby Live listening…")
                : (startedWithAEC ? "Hands-free listening (AEC)…" : "Hands-free listening…")
            if liveOverlay {
                DigbyLiveHUD.shared.setMicListening(true)
                if DigbyLiveHUD.shared.isVisible {
                    DigbyLiveHUD.shared.show(phase: .listening)
                }
                self.onLiveOverlayStateChange?(true, "listening")
            } else {
                self.postHandsFreeEvent("started")
                if DigbyLiveHUD.shared.isVisible {
                    DigbyLiveHUD.shared.show(phase: .listening)
                }
            }
        }
    }

    private func fallbackFromAECtoCaptureSession() {
        handsFreeLock.lock()
        let active = handsFreeActive
        let wasAEC = handsFreeUsingAEC
        handsFreeUsingAEC = false
        handsFreeLock.unlock()
        guard active, wasAEC else { return }
        let settings = VoiceSettingsStore.shared.settings
        if let err = handsFreeCapture.start(settings: settings) {
            stopHandsFreeSession(notifyWeb: true)
            postHandsFreeEvent("error", extra: ["kind": "mic-failed", "message": err])
        } else {
            status = "Hands-free listening…"
        }
    }

    func stopHandsFreeSession(notifyWeb: Bool = true) {
        handsFreeLock.lock()
        let wasActive = handsFreeActive
        let wasOverlay = handsFreeLiveOverlayMode
        handsFreeActive = false
        handsFreeLiveOverlayMode = false
        handsFreeUsingAEC = false
        handsFreeUtteranceStage = .idle
        handsFreeUtteranceEpoch &+= 1
        handsFreeUtterancePCM.removeAll(keepingCapacity: false)
        handsFreePreRoll.removeAll(keepingCapacity: false)
        handsFreeWebSpeaking = false
        handsFreeWebStoppedUptime = 0
        handsFreeLiveInterimCaption = ""
        speculativeDispatched = false
        speculativeResultText = nil
        handsFreeLock.unlock()

        handsFreeStreamingSpeech.stop()
        VoiceProcessingAECSession.shared.stop()
        _ = handsFreeCapture.stop()
        NativeTTSPlayer.shared.bargeInStop()
        DigbyLiveHUD.shared.setMicListening(false)
        DigbyLiveHUD.shared.setSpeaking(false)
        DigbyLiveHUD.shared.setInterimTranscript("")
        if wasActive {
            status = "Voice ready"
            if wasOverlay {
                DispatchQueue.main.async { [weak self] in
                    if DigbyLiveHUD.shared.isVisible {
                        DigbyLiveHUD.shared.show(phase: .idle)
                    }
                    self?.onLiveOverlayStateChange?(false, "idle")
                }
            } else if notifyWeb {
                postHandsFreeEvent("stopped")
            }
        }
    }

    private func speakViaNativeTTS(text: String, voice: String?, ghost: Bool, chatId: String?) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            postHandsFreeEvent("speechEnded")
            return
        }
        let isHeadphones = AudioDeviceCatalog.isDefaultOutputHeadphones()
        handsFreeLock.lock()
        handsFreeOutputIsHeadphones = isHeadphones
        handsFreeLock.unlock()
        let invoke: (String?) -> Void = { token in
            NativeTTSPlayer.shared.speak(
                text: trimmed,
                voice: voice,
                authToken: token,
                ghost: ghost,
                chatId: chatId,
                allowOfflineSystemVoiceFallback: ghost
            )
        }
        if let provider = authTokenProvider {
            provider(invoke)
        } else {
            invoke(nil)
        }
    }

    /// Runs on `AudioCaptureSession.sampleQueue` (16 kHz Float32 slices).
    private func processHandsFreeSamples(_ samples: [Float], uptime: TimeInterval) {
        let nativeEchoGuard = NativeTTSPlayer.shared.isEchoGuardActive(now: uptime)
        let nativePlaybackNonIdle = (NativeTTSPlayer.shared.phase != .idle)

        handsFreeLock.lock()
        guard handsFreeActive else {
            handsFreeLock.unlock()
            return
        }

        let webEchoGuard = handsFreeWebSpeaking
            || (handsFreeWebStoppedUptime > 0 && (uptime - handsFreeWebStoppedUptime) < NativeTTSPlayer.defaultEchoTailSeconds)
        let echoGuardActive = nativeEchoGuard || webEchoGuard
        let isHeadphones = handsFreeOutputIsHeadphones
        let hardwareAECActive = handsFreeUsingAEC && VoiceProcessingAECSession.shared.isRunning

        // Speaker echo-gating (when hardware VoiceProcessingIO AEC is NOT running):
        // When Digby is speaking through Mac speakers (not headphones), mute VAD
        // onset and flush pre-roll across playback + 650 ms room decay tail so
        // Digby's own voice can never trigger a self-talking loop.
        if echoGuardActive && !isHeadphones && !hardwareAECActive && handsFreeUtteranceStage != .confirmed {
            if handsFreeUtteranceStage == .pending {
                handsFreeUtteranceStage = .idle
                handsFreeUtterancePCM.removeAll(keepingCapacity: true)
                handsFreeBoundary.cancelPending()
            }
            handsFreePreRoll.removeAll(keepingCapacity: true)
            let shouldPushQuietHud = (uptime - handsFreeLastHudPush >= 0.05)
            if shouldPushQuietHud {
                handsFreeLastHudPush = uptime
            }
            handsFreeLock.unlock()
            if shouldPushQuietHud {
                DispatchQueue.main.async {
                    if DigbyLiveHUD.shared.isVisible {
                        DigbyLiveHUD.shared.pushAudioLevel(0)
                    }
                }
            }
            return
        }

        let (edges, peak) = handsFreeBoundary.inspect(
            samples: samples,
            sampleRate: 16_000,
            end: uptime,
            playbackActive: echoGuardActive
        )
        if handsFreeStreamingSpeech.isRunning && (!echoGuardActive || isHeadphones || hardwareAECActive) {
            handsFreeStreamingSpeech.feed(samples16k: samples)
        }
        let nowVoiced = handsFreeBoundary.voiced
        let quietSec = handsFreeBoundary.quiet
        let hasVoice = (handsFreeBoundary.lastVoice != nil)

        var triggerBargeIn = false
        var triggerSpeechStartUI = false
        var triggerSpeechEndUIOnly = false
        var triggerSpeculativePCM: ([Float], UInt64)? = nil
        var finalizeJob: ([Float], UInt64, String?, Bool, String?, UtteranceMetrics)? = nil
        var shouldPushHudLevel = false

        if uptime - handsFreeLastHudPush >= 0.05 { // ~20 Hz isolated meter
            handsFreeLastHudPush = uptime
            shouldPushHudLevel = true
        }

        // Buffer audio cleanly across idle (320 ms pre-roll) -> pending -> confirmed.
        if edges.contains(.onset) && handsFreeUtteranceStage == .idle {
            handsFreeUtteranceStage = .pending
            handsFreeUtterancePCM = handsFreePreRoll
            handsFreeUtterancePCM.append(contentsOf: samples)
            handsFreePreRoll.removeAll(keepingCapacity: true)
        } else if handsFreeUtteranceStage == .pending || handsFreeUtteranceStage == .confirmed {
            if handsFreeUtterancePCM.count < 16_000 * 24 {
                handsFreeUtterancePCM.append(contentsOf: samples)
            }
        } else {
            // Keep ~320 ms pre-roll ring so speech onset syllables are never clipped.
            handsFreePreRoll.append(contentsOf: samples)
            if handsFreePreRoll.count > 5_120 {
                handsFreePreRoll.removeFirst(handsFreePreRoll.count - 5_120)
            }
        }

        // Short click / transient bump rejected before reaching minSpeechSeconds.
        if edges.contains(.cancelled) && handsFreeUtteranceStage == .pending {
            handsFreeUtteranceStage = .idle
            handsFreeUtterancePCM.removeAll(keepingCapacity: true)
        }

        // Confirmed real voiced speech (>= 250 ms normal, >= 380 ms + +12 dB on headphone barge-in).
        if edges.contains(.began) && handsFreeUtteranceStage != .confirmed {
            handsFreeUtteranceStage = .confirmed
            handsFreeUtteranceEpoch &+= 1
            speculativeDispatched = false
            speculativeResultText = nil
            if nativePlaybackNonIdle || handsFreeWebSpeaking {
                triggerBargeIn = true
            } else {
                triggerSpeechStartUI = true
            }
        }

        if handsFreeUtteranceStage == .confirmed {
            // +6 dB trailing-syllable cancellation for any in-flight speculative pass.
            if speculativeDispatched && SpeechBoundary.isTrailingSpeechSpike(rms: peak, baselineRms: speculativeBaselineRms) {
                speculativeDispatched = false
                speculativeResultText = nil
                speculativeEpoch &+= 1
            }

            let currentEpoch = handsFreeUtteranceEpoch
            let specText = (speculativeResultEpoch == currentEpoch) ? speculativeResultText : nil
            let liveCaption = handsFreeLiveInterimCaption
            let isOverlayMode = handsFreeLiveOverlayMode

            // Speculative early local `transcribe.cpp` pass only once real speech acoustics are solid.
            if !nowVoiced && !speculativeDispatched && !echoGuardActive
                && quietSec >= 0.22
                && handsFreeBoundary.voicedDuration >= 0.30
                && handsFreeBoundary.utteranceSnrDb >= 10.0
                && handsFreeBoundary.utterancePeakDb >= -36.0
            {
                let trimmedSpec = HandsFreeAudioGate.trimSilence(
                    pcm16k: handsFreeUtterancePCM,
                    noiseFloorDb: handsFreeBoundary.utteranceStartFloorDb
                )
                if trimmedSpec.count >= 3_200 {
                    speculativeDispatched = true
                    speculativeEpoch = currentEpoch
                    speculativeBaselineRms = max(0.002, handsFreeBoundary.noiseFloor * 1.5)
                    triggerSpeculativePCM = (trimmedSpec, currentEpoch)
                }
            }

            // Combine speculative GGUF text with live streaming captions so endpointing
            // NEVER falls back to an empty-string blind timer while captions are flowing!
            let endpointHint: String = {
                if let s = specText, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return s }
                return liveCaption
            }()
            let syntaxDelay = SpeechEndpointPolicy.silenceDelay(
                for: endpointHint,
                mode: isOverlayMode ? .liveCommand : .handsFree
            )
            let maxDurationHit = Double(handsFreeUtterancePCM.count) / 16_000.0 >= 22.0
            let escaped = edges.contains(.noiseEscaped)
            let endpointHit: Bool
            if escaped || maxDurationHit {
                endpointHit = true
            } else if let d = syntaxDelay {
                endpointHit = !nowVoiced && hasVoice && quietSec >= d
            } else {
                // Syntax signaled HOLD (trailing verb/filler/open quote/incomplete clause) — allow up to 2.6 s.
                endpointHit = !nowVoiced && hasVoice && quietSec >= 2.6
            }

            if endpointHit {
                let metrics = handsFreeBoundary.utteranceMetrics(endedByNoiseEscape: escaped)
                let rawPCM = handsFreeUtterancePCM
                let reusableSpec = (!escaped && speculativeDispatched && speculativeResultEpoch == currentEpoch)
                    ? speculativeResultText
                    : nil
                let ghostFlag = handsFreeGhost
                let cid = handsFreeChatId
                handsFreeUtteranceStage = .idle
                handsFreeUtterancePCM.removeAll(keepingCapacity: true)
                handsFreeLiveInterimCaption = ""
                speculativeDispatched = false
                speculativeResultText = nil
                handsFreeBoundary.resetUtterance()
                handsFreeStreamingSpeech.clearTurn()

                if HandsFreeAudioGate.shouldTranscribe(metrics: metrics) {
                    let trimmedPCM = HandsFreeAudioGate.trimSilence(
                        pcm16k: rawPCM,
                        noiseFloorDb: metrics.noiseFloorDb
                    )
                    if trimmedPCM.count >= 3_200 { // >= 200 ms active speech + pad
                        finalizeJob = (trimmedPCM, currentEpoch, reusableSpec, ghostFlag, cid, metrics)
                    } else {
                        triggerSpeechEndUIOnly = true
                    }
                } else {
                    triggerSpeechEndUIOnly = true
                }
            }
        }

        handsFreeLock.unlock()

        handsFreeLock.lock()
        let isOverlaySnapshot = handsFreeLiveOverlayMode
        handsFreeLock.unlock()

        if shouldPushHudLevel {
            DispatchQueue.main.async {
                if DigbyLiveHUD.shared.isVisible {
                    DigbyLiveHUD.shared.pushAudioLevel(peak)
                }
            }
        }

        if triggerBargeIn {
            // Stop TTS immediately & notify either Live Overlay or Web UI.
            NativeTTSPlayer.shared.bargeInStop()
            DispatchQueue.main.async { [weak self] in
                if isOverlaySnapshot {
                    self?.onLiveOverlayStateChange?(true, "hearing")
                } else {
                    self?.postHandsFreeEvent("bargeIn")
                    self?.postHandsFreeEvent("vad", extra: ["vad": "speech"])
                }
            }
        } else if triggerSpeechStartUI {
            DispatchQueue.main.async { [weak self] in
                if isOverlaySnapshot {
                    self?.onLiveOverlayStateChange?(true, "hearing")
                } else {
                    self?.postHandsFreeEvent("vad", extra: ["vad": "speech"])
                }
            }
        }

        if let (specPCM, epoch) = triggerSpeculativePCM {
            runSpeculativeLocalTranscribe(pcm16k: specPCM, epoch: epoch)
        }

        if triggerSpeechEndUIOnly {
            DispatchQueue.main.async { [weak self] in
                DigbyLiveHUD.shared.setInterimTranscript("")
                if isOverlaySnapshot {
                    self?.onLiveOverlayStateChange?(true, "listening")
                } else {
                    self?.postHandsFreeEvent("vad", extra: ["vad": "silence"])
                }
            }
        }

        if let (finalPCM, epoch, cachedSpec, ghostFlag, cid, metrics) = finalizeJob {
            DispatchQueue.main.async { [weak self] in
                DigbyLiveHUD.shared.setInterimTranscript("")
                if isOverlaySnapshot {
                    self?.onLiveOverlayStateChange?(true, "transcribing")
                } else {
                    self?.postHandsFreeEvent("vad", extra: ["vad": "silence"])
                }
                self?.finalizeHandsFreeUtterance(
                    pcm16k: finalPCM,
                    epoch: epoch,
                    speculativeText: cachedSpec,
                    ghost: ghostFlag,
                    chatId: cid,
                    metrics: metrics
                )
            }
        }
    }

    /// Snapshot running macOS regular app names strictly on the main thread
    /// into `cachedRunningAppNames` for safe background ASR vocabulary merging.
    private func refreshRunningAppVocabularyCache() {
        let capture = { [weak self] in
            guard let self = self else { return }
            let running = NSWorkspace.shared.runningApplications
                .filter { $0.activationPolicy == .regular }
                .compactMap { $0.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { $0.count >= 3 && $0.count <= 32 }
            let capped = Array(running.prefix(24))
            self.handsFreeLock.lock()
            self.cachedRunningAppNames = capped
            self.handsFreeLock.unlock()
        }
        if Thread.isMainThread { capture() } else { DispatchQueue.main.async(execute: capture) }
    }

    /// Merge cached running macOS application names into ASR vocabulary bias
    /// (100% thread-safe from both main and background audio queues).
    private func mergedLiveVocabulary(base: [String]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for item in base {
            let t = item.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty && seen.insert(t.lowercased()).inserted {
                out.append(t)
            }
        }
        handsFreeLock.lock()
        let running = cachedRunningAppNames
        handsFreeLock.unlock()
        for name in running {
            if seen.insert(name.lowercased()).inserted {
                out.append(name)
            }
        }
        return out
    }

    /// Runs an opportunistic local Metal GGUF pass during silence hangover so
    /// crisp commands return with near-zero post-silence STT latency.
    private func runSpeculativeLocalTranscribe(pcm16k: [Float], epoch: UInt64) {
        let settings = VoiceSettingsStore.shared.settings
        guard settings.modelId != "apple_speech",
              TranscribeEngine.shared.isLibraryAvailable,
              let modelURL = ModelManager.shared.resolvedModelURL(for: settings)
        else { return }
        let spec = ASRModelSpec.find(settings.modelId)
        let vocab = mergedLiveVocabulary(base: settings.vocabulary)
        TranscribeEngine.shared.transcribe(
            pcm16k: pcm16k,
            modelURL: modelURL,
            language: settings.language,
            vocabulary: vocab,
            vocabularySupport: spec.vocabularySupport,
            unloadIdleMinutes: settings.unloadIdleMinutes
        ) { [weak self] result in
            guard let self = self, case .success(let output) = result else { return }
            self.handsFreeLock.lock()
            if self.handsFreeActive && self.speculativeDispatched && self.speculativeEpoch == epoch {
                self.speculativeResultText = output.text
                self.speculativeResultEpoch = epoch
            }
            self.handsFreeLock.unlock()
            let trimmed = output.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                DigbyLiveHUD.shared.setInterimTranscript(trimmed)
            }
        }
    }

    private func finalizeHandsFreeUtterance(
        pcm16k: [Float],
        epoch: UInt64,
        speculativeText: String?,
        ghost: Bool,
        chatId: String?,
        metrics: UtteranceMetrics
    ) {
        guard pcm16k.count >= 3_200 else { return } // ignore <200 ms trimmed clips
        let settings = VoiceSettingsStore.shared.settings
        handsFreeLock.lock()
        let isOverlay = handsFreeLiveOverlayMode
        handsFreeLock.unlock()

        handsFreeTranscribingCount += 1
        if !isOverlay {
            postHandsFreeEvent("transcribing", extra: ["count": handsFreeTranscribingCount])
        }

        let deliver: (String?) -> Void = { [weak self] rawText in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.handsFreeTranscribingCount = max(0, self.handsFreeTranscribingCount - 1)
                self.handsFreeLock.lock()
                let stillOn = self.handsFreeActive
                let stillOverlay = self.handsFreeLiveOverlayMode
                self.handsFreeLock.unlock()

                if !stillOverlay {
                    self.postHandsFreeEvent("transcribing", extra: ["count": self.handsFreeTranscribingCount])
                }
                guard stillOn else { return }

                guard let raw = rawText?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
                    if stillOverlay {
                        self.onLiveOverlayStateChange?(true, "listening")
                    } else {
                        self.postHandsFreeEvent("notice", extra: ["kind": "empty"])
                    }
                    return
                }
                guard HandsFreeAudioGate.shouldAcceptTranscript(raw, metrics: metrics) else {
                    if stillOverlay {
                        self.onLiveOverlayStateChange?(true, "listening")
                    }
                    return
                }

                TranscriptCorrectionPipeline.process(rawText: raw, settings: settings) { [weak self] corrected in
                    guard let self = self else { return }
                    let finalText = corrected.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard HandsFreeAudioGate.shouldAcceptTranscript(finalText, metrics: metrics) else {
                        if stillOverlay {
                            self.onLiveOverlayStateChange?(true, "listening")
                        }
                        return
                    }
                    if stillOverlay {
                        // Standalone Digby Live Overlay path: NEVER posts to web chat composer!
                        if SpeechEndpointPolicy.isStopCommand(finalText) {
                            NativeTTSPlayer.shared.bargeInStop()
                            self.onLiveOverlayStopCommand?(finalText)
                            return
                        }
                        self.onLiveOverlayUtterance?(finalText)
                        return
                    }
                    if SpeechEndpointPolicy.isStopCommand(finalText) {
                        NativeTTSPlayer.shared.bargeInStop()
                        self.postHandsFreeEvent("stopCommand", extra: ["text": finalText])
                        return
                    }
                    if let handler = self.onHandsFreeInstantCommand, handler(finalText) {
                        self.postHandsFreeEvent("instantLocal", extra: ["text": finalText])
                        return
                    }
                    self.postHandsFreeEvent("transcript", extra: ["text": finalText])
                }
            }
        }

        // Fast path: reuse valid speculative Metal GGUF transcript if zero trailing speech arrived.
        if let specText = speculativeText, !specText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            deliver(specText)
            return
        }

        // Primary local Metal GGUF path (required in Ghost chats).
        if settings.modelId != "apple_speech",
           TranscribeEngine.shared.isLibraryAvailable,
           let modelURL = ModelManager.shared.resolvedModelURL(for: settings) {
            let spec = ASRModelSpec.find(settings.modelId)
            refreshRunningAppVocabularyCache()
            let vocab = mergedLiveVocabulary(base: settings.vocabulary)
            TranscribeEngine.shared.transcribe(
                pcm16k: pcm16k,
                modelURL: modelURL,
                language: settings.language,
                vocabulary: vocab,
                vocabularySupport: spec.vocabularySupport,
                unloadIdleMinutes: settings.unloadIdleMinutes
            ) { [weak self] result in
                switch result {
                case .success(let output):
                    deliver(output.text)
                case .failure:
                    if ghost {
                        DispatchQueue.main.async {
                            self?.handsFreeTranscribingCount = max(0, (self?.handsFreeTranscribingCount ?? 1) - 1)
                            if isOverlay {
                                self?.onLiveOverlayStateChange?(true, "listening")
                            } else {
                                self?.postHandsFreeEvent("transcribing", extra: ["count": self?.handsFreeTranscribingCount ?? 0])
                                self?.postHandsFreeEvent("notice", extra: ["kind": "transcribe-failed"])
                            }
                        }
                    } else {
                        self?.transcribeHandsFreeViaCloud(pcm16k: pcm16k, ghost: false, chatId: chatId, deliver: deliver)
                    }
                }
            }
            return
        }

        if ghost {
            handsFreeTranscribingCount = max(0, handsFreeTranscribingCount - 1)
            if isOverlay {
                onLiveOverlayStateChange?(true, "listening")
            } else {
                postHandsFreeEvent("transcribing", extra: ["count": handsFreeTranscribingCount])
                postHandsFreeEvent("notice", extra: ["kind": "transcribe-failed"])
            }
            return
        }

        transcribeHandsFreeViaCloud(pcm16k: pcm16k, ghost: false, chatId: chatId, isOverlay: isOverlay, allowRefreshRetry: true, deliver: deliver)
    }

    private func transcribeHandsFreeViaCloud(
        pcm16k: [Float],
        ghost: Bool,
        chatId: String?,
        isOverlay: Bool = false,
        allowRefreshRetry: Bool = true,
        deliver: @escaping (String?) -> Void
    ) {
        let wavData = Self.encodeWav16kMonoPCM(pcm16k)
        let b64 = wavData.base64EncodedString()
        let sendWithToken: (String?) -> Void = { [weak self] token in
            guard let self = self else { return }
            guard let tok = token, !tok.isEmpty else {
                DispatchQueue.main.async {
                    if !isOverlay {
                        self.postHandsFreeEvent("notice", extra: ["kind": "transcribe-failed"])
                    }
                    deliver(nil)
                }
                return
            }
            let url = DigbyServerConfig.shared.transcribeURL
            var req = URLRequest(url: url, timeoutInterval: 25)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization")
            var payload: [String: Any] = [
                "audio": b64,
                "mimeType": "audio/wav",
                "filename": "recording.wav",
            ]
            if ghost {
                payload["ghost"] = true
                payload["cleanup"] = false
            }
            if let cid = chatId, !cid.isEmpty {
                payload["chatId"] = cid
            }
            req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
            URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
                guard let self = self else { return }
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                if code == 401, allowRefreshRetry, let refresh = self.authTokenRefreshProvider {
                    DispatchQueue.main.async {
                        refresh { [weak self] freshTok in
                            guard let self = self, let fresh = freshTok, !fresh.isEmpty else {
                                deliver(nil)
                                return
                            }
                            self.transcribeHandsFreeViaCloud(
                                pcm16k: pcm16k,
                                ghost: ghost,
                                chatId: chatId,
                                isOverlay: isOverlay,
                                allowRefreshRetry: false,
                                deliver: deliver
                            )
                        }
                    }
                    return
                }
                guard error == nil, code >= 200, code < 300, let data = data,
                      let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                else {
                    DispatchQueue.main.async {
                        if !isOverlay {
                            self.postHandsFreeEvent("notice", extra: ["kind": "transcribe-failed"])
                        }
                    }
                    deliver(nil)
                    return
                }
                let text = (json["text"] as? String)
                    ?? ((json["data"] as? [String: Any])?["text"] as? String)
                    ?? ""
                deliver(text)
            }.resume()
        }
        if let provider = authTokenProvider {
            provider(sendWithToken)
        } else {
            sendWithToken(nil)
        }
    }

    private func postHandsFreeEvent(_ event: String, extra: [String: Any] = [:]) {
        var detail: [String: Any] = ["event": event]
        for (k, v) in extra { detail[k] = v }
        guard let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8)
        else { return }
        let js = "window.dispatchEvent(new CustomEvent('digby:hands-free', { detail: \(json) }));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }
}
