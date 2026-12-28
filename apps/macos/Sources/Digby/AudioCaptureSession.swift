import Accelerate
import AVFoundation
import CoreMedia
import Foundation

// ── Reliable 16 kHz Mono Float32 PCM Recorder (AVCaptureSession) ─────────────
// Uses AVCaptureSession + AVCaptureAudioDataOutput instead of AVAudioEngine +
// AudioUnitSetProperty(kAudioOutputUnitProperty_CurrentDevice), which silently
// produces 0 tap callbacks on non-default USB microphones (e.g. Logitech C920)
// when the system default input is a Bluetooth headset.
//
// Features:
//   - Direct 16 kHz mono Float32 PCM output (no AVAudioConverter drift)
//   - Respects the user's macOS System Default microphone by default
//   - Skips virtual loopback devices (Teams / NoMachine / BlackHole) when
//     auto-selecting a non-Bluetooth mic
//   - 1.2s audio-arrival watchdog: if an overridden device emits 0 callbacks,
//     automatically fails over to the system default microphone
//   - Holds a latency-critical ProcessInfo activity while active so App Nap
//     never throttles recording when Digby is in the background

final class AudioCaptureSession: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate {
    private static let sampleQueueKey = DispatchSpecificKey<UInt8>()
    private let sampleQueue: DispatchQueue = {
        let q = DispatchQueue(label: "ai.digby.audio-capture", qos: .userInteractive)
        q.setSpecific(key: AudioCaptureSession.sampleQueueKey, value: 1)
        return q
    }()
    private let pcmLock = NSLock()
    private var samples: [Float] = []
    private var callbackCount: Int = 0
    private var session: AVCaptureSession?
    private var watchdogTimer: Timer?
    private var activityToken: NSObjectProtocol?
    private var usedNonDefaultDevice = false
    private var isActive = false

    var onLevel: ((Float) -> Void)?
    /// Optional high-frequency 16 kHz Float32 sample slice callback (runs on `sampleQueue`)
    /// used by `SpeechBoundary` SIMD VAD & hands-free barge-in.
    var onSamples: (([Float], TimeInterval) -> Void)?
    /// When `false`, slices are delivered strictly via `onSamples` without
    /// retaining an unbounded copy in `samples` (prevents ~38 MB memory growth
    /// during long continuous hands-free sessions).
    var retainSamples: Bool = true

    /// Start capturing 16 kHz mono Float32 PCM audio.
    /// Returns nil on success, or a human-readable error message on failure.
    func start(settings: VoiceSettingsData) -> String? {
        stopAndResetInternal()

        let resolved = resolveCaptureDevice(settings: settings)
        guard let device = resolved.device else {
            return "No active microphone input detected"
        }
        usedNonDefaultDevice = resolved.isOverridden

        if let err = beginSession(with: device) {
            // If an explicitly selected / non-default device failed to open, fall back to System Default.
            if resolved.isOverridden, let fallback = AVCaptureDevice.default(for: .audio), fallback.uniqueID != device.uniqueID {
                usedNonDefaultDevice = false
                if let fallbackErr = beginSession(with: fallback) {
                    return fallbackErr
                }
            } else {
                return err
            }
        }

        activityToken = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
            reason: "Digby Voice Dictation"
        )
        isActive = true

        // Watchdog: if a non-default device yields zero audio buffers within 1.2s,
        // automatically fail over to the system default microphone so dictation never dies silently.
        if usedNonDefaultDevice {
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.isActive else { return }
                self.watchdogTimer?.invalidate()
                self.watchdogTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: false) { [weak self] _ in
                    self?.checkAudioArrivalAndFallbackIfNeeded()
                }
            }
        }

        return nil
    }

    /// Stop recording and return all captured 16 kHz mono Float32 PCM samples.
    func stop() -> [Float] {
        isActive = false
        invalidateWatchdogOnMain()

        if let s = session {
            s.stopRunning()
            session = nil
        }

        // Drain any in-flight sample callback on sampleQueue before reading samples
        // (skip sync if stop() was somehow invoked from sampleQueue itself).
        if DispatchQueue.getSpecific(key: Self.sampleQueueKey) == nil {
            sampleQueue.sync {}
        }

        if let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
            activityToken = nil
        }

        pcmLock.lock()
        let out = samples
        samples.removeAll(keepingCapacity: false)
        callbackCount = 0
        pcmLock.unlock()
        return out
    }

    /// Non-destructive snapshot of currently buffered 16 kHz Float32 samples
    /// (used for speculative early `transcribe.cpp` passes before silence hangover completes).
    func snapshotSamples() -> [Float] {
        pcmLock.lock()
        let out = samples
        pcmLock.unlock()
        return out
    }

    /// Drain currently buffered 16 kHz mono Float32 PCM samples without stopping the session
    /// (used by LocalMeetingCaptureController for rolling transcription windows).
    func drainSamples() -> [Float] {
        pcmLock.lock()
        let out = samples
        samples.removeAll(keepingCapacity: true)
        pcmLock.unlock()
        return out
    }

    /// Cancel recording and discard all buffered samples.
    func cancel() {
        _ = stop()
    }

    // MARK: - Internal

    private func invalidateWatchdogOnMain() {
        if Thread.isMainThread {
            watchdogTimer?.invalidate()
            watchdogTimer = nil
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.watchdogTimer?.invalidate()
                self?.watchdogTimer = nil
            }
        }
    }

    private func stopAndResetInternal() {
        invalidateWatchdogOnMain()
        session?.stopRunning()
        session = nil
        if let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
            activityToken = nil
        }
        pcmLock.lock()
        samples.removeAll(keepingCapacity: true)
        samples.reserveCapacity(16_000 * 30)
        callbackCount = 0
        pcmLock.unlock()
    }

    private func resolveCaptureDevice(settings: VoiceSettingsData) -> (device: AVCaptureDevice?, isOverridden: Bool) {
        if let uid = settings.inputDeviceUID, !uid.isEmpty,
           let picked = AVCaptureDevice(uniqueID: uid) {
            let defUID = AVCaptureDevice.default(for: .audio)?.uniqueID
            return (picked, picked.uniqueID != defUID)
        }

        if settings.avoidBluetoothMic && AudioDeviceCatalog.defaultInputDeviceIsBluetooth() {
            if let preferredUID = AudioDeviceCatalog.preferredNonBluetoothDeviceUID(),
               let nonBT = AVCaptureDevice(uniqueID: preferredUID) {
                return (nonBT, true)
            }
        }

        return (AVCaptureDevice.default(for: .audio), false)
    }

    private func beginSession(with device: AVCaptureDevice) -> String? {
        let captureSession = AVCaptureSession()
        captureSession.beginConfiguration()

        let input: AVCaptureDeviceInput
        do {
            input = try AVCaptureDeviceInput(device: device)
        } catch {
            captureSession.commitConfiguration()
            return "Couldn't open microphone: \(error.localizedDescription)"
        }
        guard captureSession.canAddInput(input) else {
            captureSession.commitConfiguration()
            return "Couldn't attach microphone input"
        }
        captureSession.addInput(input)

        let output = AVCaptureAudioDataOutput()
        output.audioSettings = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: 16_000.0,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsNonInterleaved: false,
        ]
        output.setSampleBufferDelegate(self, queue: sampleQueue)
        guard captureSession.canAddOutput(output) else {
            captureSession.commitConfiguration()
            return "Couldn't configure 16 kHz audio capture"
        }
        captureSession.addOutput(output)
        captureSession.commitConfiguration()
        captureSession.startRunning()

        guard captureSession.isRunning else {
            return "Couldn't start the microphone"
        }

        self.session = captureSession
        return nil
    }

    private func checkAudioArrivalAndFallbackIfNeeded() {
        guard isActive else { return }
        pcmLock.lock()
        let count = callbackCount
        pcmLock.unlock()
        guard count == 0 else { return }

        guard let fallback = AVCaptureDevice.default(for: .audio) else { return }
        session?.stopRunning()
        session = nil
        usedNonDefaultDevice = false
        _ = beginSession(with: fallback)
    }

    // MARK: - AVCaptureAudioDataOutputSampleBufferDelegate

    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        guard let blockBuf = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        var totalLength = 0
        var dataPtr: UnsafeMutablePointer<Int8>?
        let status = CMBlockBufferGetDataPointer(
            blockBuf,
            atOffset: 0,
            lengthAtOffsetOut: nil,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPtr
        )
        guard status == kCMBlockBufferNoErr, let ptr = dataPtr, totalLength >= MemoryLayout<Float>.size else {
            return
        }

        let floatCount = totalLength / MemoryLayout<Float>.size
        var rms: Float = 0

        var copiedSlice: [Float] = []
        let captureSamplesHandler = onSamples

        ptr.withMemoryRebound(to: Float.self, capacity: floatCount) { floatPtr in
            vDSP_rmsqv(floatPtr, 1, &rms, vDSP_Length(floatCount))
            if !rms.isFinite { rms = 0 }

            let buf = UnsafeBufferPointer(start: floatPtr, count: floatCount)
            if captureSamplesHandler != nil {
                copiedSlice = Array(buf)
            }

            pcmLock.lock()
            callbackCount += 1
            // Cap buffer at 10 minutes (~38 MB) to stay memory-safe when retaining samples.
            if retainSamples && samples.count < 16_000 * 600 {
                samples.append(contentsOf: buf)
            }
            pcmLock.unlock()
        }

        if let samplesHandler = captureSamplesHandler, !copiedSlice.isEmpty {
            samplesHandler(copiedSlice, ProcessInfo.processInfo.systemUptime)
        }

        let levelCallback = onLevel
        DispatchQueue.main.async {
            levelCallback?(rms)
        }
    }
}
