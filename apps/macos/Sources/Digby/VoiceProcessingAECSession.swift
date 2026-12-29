import Accelerate
import AVFoundation
import Foundation

// ── Shared VoiceProcessingIO Full-Duplex Speaker AEC Engine ──────────────────
// Opt-in hardware Acoustic Echo Cancellation (Apple's `VoiceProcessingIO`) for
// built-in MacBook speakers + built-in microphone so users can barge in over
// Digby's spoken replies even without wearing headphones.
//
// Safety invariants:
//   - Only engages when ALL conditions hold:
//       1. User enabled `speakerFullDuplexAEC` in Digby Live Settings
//       2. Output is built-in/external speakers (NOT headphones/AirPods — those
//          already have full-duplex barge-in without VPIO Bluetooth HFP drop)
//       3. Input is the system default built-in mic (NOT Bluetooth, NOT an
//          overridden USB mic that drops AVAudioEngine tap callbacks)
//   - Runs BOTH input capture (16 kHz mono Float32 via AVAudioConverter) and
//     TTS playback (`AVAudioPlayerNode`) on the SAME `AVAudioEngine` so VPIO's
//     reference render path cancels Digby's voice out of the mic signal.
//   - 1.2 s arrival watchdog: if VPIO yields 0 audio callbacks, shuts down cleanly
//     and invokes `onWatchdogFallback` so `VoiceMode` seamlessly falls back to
//     `AudioCaptureSession` + half-duplex speaker echo gating.

final class VoiceProcessingAECSession {
    static let shared = VoiceProcessingAECSession()

    private let lock = NSLock()
    private let sampleQueue = DispatchQueue(label: "ai.digby.vpio-aec", qos: .userInteractive)
    private var engine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?
    private var converter: AVAudioConverter?
    private var targetFormat: AVAudioFormat?
    private var callbackCount: Int = 0
    private var watchdogTimer: Timer?
    private var configChangeObserver: NSObjectProtocol?
    private(set) var isRunning: Bool = false

    var onSamples: (([Float], TimeInterval) -> Void)?
    var onWatchdogFallback: (() -> Void)?

    private init() {}

    /// Eligibility predicate separated out for deterministic unit testing.
    static func isEligible(
        enabledInSettings: Bool,
        outputIsHeadphones: Bool,
        inputIsBluetooth: Bool,
        hasCustomInputDeviceUID: Bool
    ) -> Bool {
        guard enabledInSettings else { return false }
        guard !outputIsHeadphones else { return false }
        guard !inputIsBluetooth else { return false }
        guard !hasCustomInputDeviceUID else { return false }
        return true
    }

    /// Start shared VoiceProcessingIO capture + playback graph.
    /// Returns `nil` on success, or an error string if VPIO could not start.
    func start(settings: VoiceSettingsData) -> String? {
        stop()

        let eligible = Self.isEligible(
            enabledInSettings: settings.speakerFullDuplexAEC,
            outputIsHeadphones: AudioDeviceCatalog.isDefaultOutputHeadphones(),
            inputIsBluetooth: AudioDeviceCatalog.defaultInputDeviceIsBluetooth(),
            hasCustomInputDeviceUID: !(settings.inputDeviceUID ?? "").isEmpty
        )
        guard eligible else {
            return "VoiceProcessingIO AEC skipped (requires built-in speakers + default non-Bluetooth mic)"
        }

        let eng = AVAudioEngine()
        let inputNode = eng.inputNode
        do {
            try inputNode.setVoiceProcessingEnabled(true)
        } catch {
            return "VoiceProcessingIO unavailable: \(error.localizedDescription)"
        }

        let player = AVAudioPlayerNode()
        eng.attach(player)
        let mixerFormat = eng.mainMixerNode.outputFormat(forBus: 0)
        eng.connect(player, to: eng.mainMixerNode, format: mixerFormat)

        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
              let dstFmt = AVAudioFormat(
                commonFormat: .pcmFormatFloat32,
                sampleRate: 16_000,
                channels: 1,
                interleaved: false
              ),
              let conv = AVAudioConverter(from: inputFormat, to: dstFmt)
        else {
            return "Couldn't configure 16 kHz AEC input converter"
        }

        lock.lock()
        self.engine = eng
        self.playerNode = player
        self.converter = conv
        self.targetFormat = dstFmt
        self.callbackCount = 0
        lock.unlock()

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { [weak self] buffer, _ in
            self?.handleTapBuffer(buffer)
        }

        do {
            try eng.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            stop()
            return "Couldn't start AEC audio engine: \(error.localizedDescription)"
        }

        lock.lock()
        self.isRunning = true
        self.configChangeObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: eng,
            queue: .main
        ) { [weak self] _ in
            guard let self = self, self.isRunning else { return }
            self.stop()
            self.onWatchdogFallback?()
        }
        lock.unlock()

        DispatchQueue.main.async { [weak self] in
            self?.watchdogTimer?.invalidate()
            self?.watchdogTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: false) { [weak self] _ in
                self?.checkWatchdog()
            }
        }
        return nil
    }

    func stop() {
        DispatchQueue.main.async { [weak self] in
            self?.watchdogTimer?.invalidate()
            self?.watchdogTimer = nil
        }

        lock.lock()
        let eng = engine
        let player = playerNode
        let obs = configChangeObserver
        configChangeObserver = nil
        engine = nil
        playerNode = nil
        converter = nil
        targetFormat = nil
        isRunning = false
        callbackCount = 0
        lock.unlock()

        if let obs = obs {
            NotificationCenter.default.removeObserver(obs)
        }
        player?.stop()
        if let eng = eng {
            eng.inputNode.removeTap(onBus: 0)
            eng.stop()
        }
    }

    /// Stop only the TTS player node (instant barge-in while keeping AEC mic open).
    func stopPlayback() {
        lock.lock()
        let player = playerNode
        lock.unlock()
        player?.stop()
    }

    /// Schedule a decoded TTS `AVAudioPCMBuffer` on the shared VoiceProcessingIO
    /// output graph so Apple's hardware AEC cancels it from the microphone input.
    /// Returns `true` if scheduled onto the live AEC engine, `false` otherwise.
    @discardableResult
    func scheduleTTSBuffer(_ sourceBuffer: AVAudioPCMBuffer, onPlayedBack: @escaping () -> Void) -> Bool {
        lock.lock()
        guard isRunning, let eng = engine, let player = playerNode, eng.isRunning else {
            lock.unlock()
            return false
        }
        let targetFmt = eng.mainMixerNode.outputFormat(forBus: 0)
        lock.unlock()

        let playbackBuffer: AVAudioPCMBuffer
        if sourceBuffer.format == targetFmt {
            playbackBuffer = sourceBuffer
        } else {
            guard let converted = Self.convertBuffer(sourceBuffer, to: targetFmt) else {
                return false
            }
            playbackBuffer = converted
        }

        if !player.isPlaying {
            player.play()
        }
        player.scheduleBuffer(playbackBuffer, completionCallbackType: .dataPlayedBack) { _ in
            onPlayedBack()
        }
        return true
    }

    // MARK: - Internal

    private func handleTapBuffer(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        guard isRunning, let conv = converter, let dstFmt = targetFormat else {
            lock.unlock()
            return
        }
        callbackCount += 1
        lock.unlock()

        let ratio = dstFmt.sampleRate / max(1.0, buffer.format.sampleRate)
        let outFrames = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 32
        guard let outBuf = AVAudioPCMBuffer(pcmFormat: dstFmt, frameCapacity: outFrames) else { return }

        var fed = false
        var convErr: NSError?
        conv.convert(to: outBuf, error: &convErr) { _, outStatus in
            if fed {
                outStatus.pointee = .noDataNow
                return nil
            }
            fed = true
            outStatus.pointee = .haveData
            return buffer
        }
        guard convErr == nil, outBuf.frameLength > 0, let ch = outBuf.floatChannelData?[0] else { return }
        let slice = Array(UnsafeBufferPointer(start: ch, count: Int(outBuf.frameLength)))
        let now = ProcessInfo.processInfo.systemUptime
        let handler = onSamples
        sampleQueue.async {
            handler?(slice, now)
        }
    }

    private func checkWatchdog() {
        lock.lock()
        let active = isRunning
        let count = callbackCount
        lock.unlock()
        guard active, count == 0 else { return }
        stop()
        onWatchdogFallback?()
    }

    private static func convertBuffer(_ src: AVAudioPCMBuffer, to dstFmt: AVAudioFormat) -> AVAudioPCMBuffer? {
        guard let conv = AVAudioConverter(from: src.format, to: dstFmt) else { return nil }
        let ratio = dstFmt.sampleRate / max(1.0, src.format.sampleRate)
        let cap = AVAudioFrameCount(ceil(Double(src.frameLength) * ratio)) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: dstFmt, frameCapacity: cap) else { return nil }
        var fed = false
        var err: NSError?
        conv.convert(to: out, error: &err) { _, outStatus in
            if fed {
                outStatus.pointee = .endOfStream
                return nil
            }
            fed = true
            outStatus.pointee = .haveData
            return src
        }
        return (err == nil && out.frameLength > 0) ? out : nil
    }
}
