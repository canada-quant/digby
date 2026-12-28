import Accelerate
import AVFoundation
import Foundation
#if canImport(Speech)
import Speech
#endif

// ── Unified Voice Engine: Room-Calibrated 2-Stage SIMD VAD & Audio Gate ────
// Combines real-hardware Mac acoustic safeguards into Digby.app:
//   - Immutable `memcpy` `SpeechBlock` audio chunks (safe across CoreAudio tap
//     buffer reuse while VAD + recognizer read concurrently)
//   - 10 ms Accelerate `vDSP_rmsqv` SIMD RMS framing with 650 ms startup room
//     calibration (absorbs mic-open pops & button clicks; learns true room
//     ambient up to -25 dBFS instead of stalling on a low hardcoded floor)
//   - 2-stage `silence -> pending -> speech` confirmation (250 ms voiced
//     speech normal / 380 ms + +12 dB during headphone playback barge-in;
//     short clicks & bumps emit `.cancelled` and are never uploaded to ASR)
//   - Playback-aware floor freeze so residual echo never corrupts room floor
//   - 750 ms steady-band fan-noise escape + 1.2 s flat-hum escape
//     (if an AC/fan turns on mid-session, promotes into floor & discards)
//   - `HandsFreeAudioGate`: objective pre-ASR voiced/SNR check, dead-silence
//     trimming, and acoustic-backed marginal-clip hallucination filter
//   - +6 dB trailing-syllable guard for speculative early STT
//   - Syntax-aware silence endpointing (320 ms crisp command,
//     480 ms chained command, 650 ms freeform, 950 ms dictation, HOLD on open
//     quotes / trailing commas / conjunctions / bare action verbs / fillers)
//   - `SpeechRanges` time-range deduplication & conditional macOS 26
//     `SpeechAnalyzer` streaming availability probe

/// High-level capture mode that influences default silence endpointing.
enum VoiceCaptureMode: String, Equatable {
    case liveCommand
    case handsFree
    case dictation
}

/// Immutable private copy of an audio buffer so CoreAudio / AVCaptureSession
/// buffer reuse never mutates samples while VAD or STT reads them.
struct SpeechBlock: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer
    let sampleRate: Double
    let time: TimeInterval
    let receivedAt: TimeInterval

    init?(_ source: AVAudioPCMBuffer, time: TimeInterval) {
        guard source.frameLength > 0,
              source.format.commonFormat == .pcmFormatFloat32,
              let copy = AVAudioPCMBuffer(pcmFormat: source.format, frameCapacity: source.frameLength)
        else { return nil }
        copy.frameLength = source.frameLength
        let origin = UnsafeMutableAudioBufferListPointer(source.mutableAudioBufferList)
        let target = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        guard origin.count == target.count else { return nil }
        for i in origin.indices {
            guard let src = origin[i].mData,
                  let dst = target[i].mData,
                  origin[i].mDataByteSize == target[i].mDataByteSize
            else { return nil }
            memcpy(dst, src, Int(origin[i].mDataByteSize))
        }
        self.buffer = copy
        self.sampleRate = source.format.sampleRate
        self.time = time
        self.receivedAt = ProcessInfo.processInfo.systemUptime
    }

    init?(samples: [Float], sampleRate: Double = 16_000, time: TimeInterval) {
        guard !samples.isEmpty,
              let fmt = AVAudioFormat(
                commonFormat: .pcmFormatFloat32,
                sampleRate: sampleRate,
                channels: 1,
                interleaved: false
              ),
              let copy = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(samples.count)),
              let dst = copy.floatChannelData?[0]
        else { return nil }
        copy.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { src in
            guard let base = src.baseAddress else { return }
            memcpy(dst, base, samples.count * MemoryLayout<Float>.size)
        }
        self.buffer = copy
        self.sampleRate = sampleRate
        self.time = time
        self.receivedAt = ProcessInfo.processInfo.systemUptime
    }
}

/// Acoustic summary captured across a single confirmed hands-free utterance.
/// Used by `HandsFreeAudioGate` to reject low-energy room noise, clicks, and
/// marginal ASR silence hallucinations using objective signal physics.
struct UtteranceMetrics: Equatable {
    let voicedDuration: TimeInterval
    let peakDb: Float
    let noiseFloorDb: Float
    let endedByNoiseEscape: Bool
    let endedByFlatNoise: Bool

    var snrDb: Float { peakDb - noiseFloorDb }
}

/// 10 ms SIMD Energy VAD with startup room-noise calibration, 2-stage
/// `silence -> pending -> speech` confirmation, playback-aware threshold &
/// floor freeze, 750 ms steady-band fan-noise escape, mid-session
/// flat-hum floor promotion, and +6 dB speculative-STT trailing-syllable guard.
struct SpeechBoundary {
    enum State: Equatable {
        case calibrating
        case silence
        case pending
        case speech
    }

    enum Edge: Equatable {
        case onset
        case cancelled
        case began
        case ended
        case noiseEscaped
    }

    // ── Calibration & adaptive room floor (dBFS domain) ──────────────────────
    /// Learn the real room ambient floor this long after mic open before any
    /// utterance can open (absorbs mouse clicks & CoreAudio startup transients).
    var calibrationSeconds: TimeInterval = 0.65
    var calibrationRiseTauSeconds: TimeInterval = 0.14
    var calibrationFallTauSeconds: TimeInterval = 0.08
    var noiseFloorMinDb: Float = -90.0
    /// Allow floor learning up to -25 dBFS (RMS ~0.056) for noisy Mac rooms.
    var noiseFloorMaxDb: Float = -25.0
    var noiseFallTauSeconds: TimeInterval = 0.30
    var noiseRiseTauSeconds: TimeInterval = 3.0
    var noiseRiseInSpeechTauSeconds: TimeInterval = 20.0

    // ── Thresholds & 2-stage hysteresis (dBFS) ───────────────────────────────
    var startMarginDb: Float = 12.0
    var absMinStartDb: Float = -40.0
    var continueMarginDb: Float = 7.0
    var absMinContinueDb: Float = -46.0
    var playbackExtraDb: Float = 12.0
    var playbackAbsMinStartDb: Float = -26.0

    // ── Confirmation & release timings (seconds) ─────────────────────────────
    /// Confirmed voiced duration needed to promote `pending -> speech` (`.began`).
    var minSpeechSeconds: TimeInterval = 0.25
    /// Confirmed voiced duration needed for full-duplex headphone barge-in.
    var bargeInMinSpeechSeconds: TimeInterval = 0.38
    /// Quiet gap that cancels an unconfirmed `.pending` click/bump (`.cancelled`).
    var pendingGapSeconds: TimeInterval = 0.14
    /// Quiet duration inside `.speech` that emits `.ended` (voice release).
    var releaseSilenceSeconds: TimeInterval = 0.12

    // ── Steady-band fan-noise escape & flat-hum promotion ────────────────────
    /// Minimum steady-noise run required to trigger fan-noise escape (seconds).
    var noiseEscapeSeconds: TimeInterval = 0.75
    /// Steady noise must stay at least this many dB below the utterance's loudest speech.
    var noiseEscapeDropDb: Float = 10.0
    /// Steady noise must stay within this narrow dB band (speech modulates much more).
    var noiseSteadyBandDb: Float = 6.0
    /// Unmodulated steady hum/AC turning on mid-session (< -24 dBFS, <= 4.5 dB span)
    /// promotes into the room floor after this many seconds instead of recording forever.
    var flatNoiseEscapeSeconds: TimeInterval = 1.20
    var flatNoiseMaxPeakDb: Float = -24.0
    var flatNoiseBandDb: Float = 4.5

    // ── Live state ───────────────────────────────────────────────────────────
    private(set) var noiseFloorDb: Float = -60.0
    /// Linear RMS view of the adaptive room floor (for callers & telemetry).
    var noiseFloor: Float { Self.dbfsToRms(noiseFloorDb) }
    private var calibratedSeconds: TimeInterval = 0
    private var hasSeenNonZeroCalibrationFrame: Bool = false
    private(set) var state: State = .calibrating
    private(set) var voiced: Bool = false
    private(set) var inConfirmedUtterance: Bool = false
    private(set) var onset: TimeInterval?
    private(set) var lastVoice: TimeInterval?
    private(set) var quiet: TimeInterval = 0
    private(set) var voicedDuration: TimeInterval = 0

    private var pendingVoiced: TimeInterval = 0
    private var pendingQuiet: TimeInterval = 0
    private var pendingOnset: TimeInterval?

    private(set) var utterancePeakDb: Float = -120.0
    private(set) var utteranceStartFloorDb: Float = -60.0
    private(set) var lastEscapeWasFlatNoise: Bool = false
    private var steadyDuration: TimeInterval = 0
    private var steadyLowDb: Float = 0
    private var steadyHighDb: Float = 0
    private var flatDuration: TimeInterval = 0
    private var flatLowDb: Float = 0
    private var flatHighDb: Float = 0

    var isCalibrating: Bool { calibrationSeconds > 0 && calibratedSeconds + 0.001 < calibrationSeconds }
    var utteranceSnrDb: Float { utterancePeakDb - utteranceStartFloorDb }

    init(
        calibrationSeconds: TimeInterval = 0.65,
        minSpeechSeconds: TimeInterval = 0.25,
        bargeInMinSpeechSeconds: TimeInterval = 0.38
    ) {
        self.calibrationSeconds = max(0, calibrationSeconds)
        self.minSpeechSeconds = max(0.02, minSpeechSeconds)
        self.bargeInMinSpeechSeconds = max(self.minSpeechSeconds, bargeInMinSpeechSeconds)
        self.state = self.calibrationSeconds > 0 ? .calibrating : .silence
    }

    /// Convert linear RMS [0..1] to dBFS, clamped cleanly at -120 dBFS.
    static func rmsToDbfs(_ rms: Float) -> Float {
        guard rms.isFinite, rms > 1e-6 else { return -120.0 }
        return max(-120.0, 20.0 * log10f(rms))
    }

    /// Convert dBFS back to linear RMS.
    static func dbfsToRms(_ db: Float) -> Float {
        if db <= -120.0 { return 0 }
        return powf(10.0, db / 20.0)
    }

    /// Current start / continue thresholds in dBFS for normal or playback mode.
    func thresholdsDb(playbackActive: Bool = false) -> (startDb: Float, continueDb: Float) {
        let extra: Float = playbackActive ? playbackExtraDb : 0.0
        let minStart = playbackActive ? playbackAbsMinStartDb : absMinStartDb
        let startDb = max(minStart, noiseFloorDb + startMarginDb + extra)
        let continueDb = max(absMinContinueDb + extra, noiseFloorDb + continueMarginDb + extra)
        return (startDb, continueDb)
    }

    /// Snapshot acoustic quality metrics for the current/just-ended utterance.
    func utteranceMetrics(endedByNoiseEscape: Bool = false) -> UtteranceMetrics {
        UtteranceMetrics(
            voicedDuration: voicedDuration,
            peakDb: utterancePeakDb,
            noiseFloorDb: utteranceStartFloorDb,
            endedByNoiseEscape: endedByNoiseEscape,
            endedByFlatNoise: endedByNoiseEscape && lastEscapeWasFlatNoise
        )
    }

    /// Cancel an unconfirmed `.pending` onset (e.g. when speaker TTS starts playing)
    /// while preserving the learned room floor and calibration state.
    mutating func cancelPending() {
        guard state == .pending else { return }
        pendingVoiced = 0
        pendingQuiet = 0
        pendingOnset = nil
        utterancePeakDb = -120.0
        state = isCalibrating ? .calibrating : .silence
    }

    /// Reset per-utterance state while retaining the learned room noise floor
    /// and calibration completion.
    mutating func resetUtterance() {
        voiced = false
        inConfirmedUtterance = false
        onset = nil
        lastVoice = nil
        quiet = 0
        voicedDuration = 0
        pendingVoiced = 0
        pendingQuiet = 0
        pendingOnset = nil
        utterancePeakDb = -120.0
        utteranceStartFloorDb = noiseFloorDb
        lastEscapeWasFlatNoise = false
        steadyDuration = 0
        steadyLowDb = 0
        steadyHighDb = 0
        flatDuration = 0
        flatLowDb = 0
        flatHighDb = 0
        state = isCalibrating ? .calibrating : .silence
    }

    private mutating func adaptNoiseFloor(db: Float, seconds: TimeInterval, riseTau: TimeInterval, fallTau: TimeInterval? = nil) {
        let clampedTarget = min(noiseFloorMaxDb, max(noiseFloorMinDb, db))
        let f = noiseFloorDb
        let tau = clampedTarget < f ? (fallTau ?? noiseFallTauSeconds) : riseTau
        guard tau > 0 else {
            noiseFloorDb = clampedTarget
            return
        }
        let alpha = Float(1.0 - Foundation.exp(-seconds / tau))
        let next = f + (clampedTarget - f) * alpha
        noiseFloorDb = min(noiseFloorMaxDb, max(noiseFloorMinDb, next))
    }

    /// Observe one ~10 ms RMS frame.
    /// - During startup calibration (`calibrationSeconds`): learns room floor fast
    ///   and never opens an utterance.
    /// - In `.silence`: `db >= startDb` opens `.pending` (`.onset`).
    /// - In `.pending`: sustained `db >= continueDb` for `minSpeechSeconds`
    ///   (`bargeInMinSpeechSeconds` during playback) confirms `.speech` (`.began`);
    ///   dropping quiet for `> pendingGapSeconds` rejects clicks (`.cancelled`).
    /// - In `.speech` / `inConfirmedUtterance`: tracks `voicedDuration`, emits
    ///   `.ended` after `releaseSilenceSeconds` quiet, re-engages mid-sentence
    ///   syllables instantaneously without re-confirmation, and escapes steady
    ///   fan/AC hum via `.noiseEscaped`.
    mutating func observe(
        rms: Float,
        seconds: TimeInterval,
        end: TimeInterval,
        playbackActive: Bool = false
    ) -> Edge? {
        guard seconds > 0 else { return nil }
        let safeRms = rms.isFinite ? max(0, rms) : 0
        let db = Self.rmsToDbfs(safeRms)

        // 1. Startup room-noise calibration window: learn real ambient floor, never fire!
        if calibrationSeconds > 0 && calibratedSeconds + 0.001 < calibrationSeconds {
            calibratedSeconds += seconds
            if !playbackActive {
                if safeRms >= 1e-6 && !hasSeenNonZeroCalibrationFrame {
                    hasSeenNonZeroCalibrationFrame = true
                    noiseFloorDb = min(noiseFloorMaxDb, max(noiseFloorMinDb, db))
                } else if hasSeenNonZeroCalibrationFrame || safeRms >= 1e-6 {
                    adaptNoiseFloor(
                        db: db,
                        seconds: seconds,
                        riseTau: calibrationRiseTauSeconds,
                        fallTau: calibrationFallTauSeconds
                    )
                }
            }
            if calibratedSeconds + 0.001 >= calibrationSeconds {
                state = .silence
                utteranceStartFloorDb = noiseFloorDb
            } else {
                state = .calibrating
            }
            return nil
        }

        let (startDb, continueDb) = thresholdsDb(playbackActive: playbackActive)

        // 2. Confirmed utterance active (either currently voiced or in brief mid-sentence pause).
        if inConfirmedUtterance {
            if db >= continueDb {
                voiced = true
                state = .speech
                quiet = 0
                voicedDuration += seconds
                lastVoice = end
                if db > utterancePeakDb {
                    utterancePeakDb = db
                }
                if !playbackActive {
                    adaptNoiseFloor(db: db, seconds: seconds, riseTau: noiseRiseInSpeechTauSeconds)
                }

                // 2a. Steady-band fan-noise escape (steady hum >= 10 dB below speech peak).
                if noiseEscapeSeconds > 0 && db <= utterancePeakDb - noiseEscapeDropDb {
                    if steadyDuration > 0 {
                        let lo = min(steadyLowDb, db)
                        let hi = max(steadyHighDb, db)
                        if hi - lo <= noiseSteadyBandDb {
                            steadyLowDb = lo
                            steadyHighDb = hi
                            steadyDuration += seconds
                        } else {
                            steadyLowDb = db
                            steadyHighDb = db
                            steadyDuration = seconds
                        }
                    } else {
                        steadyLowDb = db
                        steadyHighDb = db
                        steadyDuration = seconds
                    }
                    if steadyDuration + 0.001 >= noiseEscapeSeconds {
                        noiseFloorDb = max(noiseFloorDb, min(noiseFloorMaxDb, steadyHighDb))
                        voiced = false
                        inConfirmedUtterance = false
                        state = .silence
                        steadyDuration = 0
                        flatDuration = 0
                        lastEscapeWasFlatNoise = false
                        return .noiseEscaped
                    }
                } else {
                    steadyDuration = 0
                }

                // 2b. Mid-session unmodulated flat-hum/AC escape (quiet < -24 dBFS, narrow <= 4.5 dB band for 1.2 s).
                if flatNoiseEscapeSeconds > 0 && utterancePeakDb < flatNoiseMaxPeakDb {
                    if flatDuration > 0 {
                        let lo = min(flatLowDb, db)
                        let hi = max(flatHighDb, db)
                        if hi - lo <= flatNoiseBandDb {
                            flatLowDb = lo
                            flatHighDb = hi
                            flatDuration += seconds
                        } else {
                            flatLowDb = db
                            flatHighDb = db
                            flatDuration = seconds
                        }
                    } else {
                        flatLowDb = db
                        flatHighDb = db
                        flatDuration = seconds
                    }
                    if flatDuration + 0.001 >= flatNoiseEscapeSeconds {
                        noiseFloorDb = max(noiseFloorDb, min(noiseFloorMaxDb, flatHighDb))
                        voiced = false
                        inConfirmedUtterance = false
                        state = .silence
                        steadyDuration = 0
                        flatDuration = 0
                        lastEscapeWasFlatNoise = true
                        return .noiseEscaped
                    }
                } else {
                    flatDuration = 0
                }
                return nil
            } else {
                quiet += seconds
                steadyDuration = 0
                flatDuration = 0
                if !voiced && !playbackActive {
                    adaptNoiseFloor(db: db, seconds: seconds, riseTau: noiseRiseTauSeconds)
                }
                if voiced && quiet >= releaseSilenceSeconds - 0.001 {
                    voiced = false
                    state = .silence
                    return .ended
                }
                return nil
            }
        }

        // 3. Unconfirmed states: `.silence` <-> `.pending`
        switch state {
        case .calibrating, .silence, .speech:
            if db >= startDb {
                state = .pending
                pendingVoiced = seconds
                pendingQuiet = 0
                pendingOnset = end - seconds
                utteranceStartFloorDb = noiseFloorDb
                utterancePeakDb = db
                lastEscapeWasFlatNoise = false
                return .onset
            }
            if !playbackActive {
                adaptNoiseFloor(db: db, seconds: seconds, riseTau: noiseRiseTauSeconds)
            }
            quiet += seconds
            return nil

        case .pending:
            let requiredSpeech = playbackActive ? bargeInMinSpeechSeconds : minSpeechSeconds
            if db >= continueDb {
                pendingVoiced += seconds
                pendingQuiet = 0
                if db > utterancePeakDb {
                    utterancePeakDb = db
                }
                if pendingVoiced >= requiredSpeech - 0.001 {
                    state = .speech
                    voiced = true
                    inConfirmedUtterance = true
                    onset = pendingOnset ?? (end - pendingVoiced)
                    lastVoice = end
                    quiet = 0
                    voicedDuration = pendingVoiced
                    pendingVoiced = 0
                    pendingQuiet = 0
                    steadyDuration = 0
                    flatDuration = 0
                    return .began
                }
                return nil
            } else {
                pendingQuiet += seconds
                if pendingQuiet > pendingGapSeconds {
                    state = .silence
                    pendingVoiced = 0
                    pendingQuiet = 0
                    pendingOnset = nil
                    utterancePeakDb = -120.0
                    return .cancelled
                }
                return nil
            }
        }
    }

    /// Inspect an `AVAudioPCMBuffer` in 10 ms SIMD windows using Accelerate `vDSP_rmsqv`.
    mutating func inspect(
        _ buffer: AVAudioPCMBuffer,
        end: TimeInterval,
        playbackActive: Bool = false
    ) -> (edges: [Edge], peak: Float) {
        guard let samples = buffer.floatChannelData?[0] else { return ([], 0) }
        let rate = buffer.format.sampleRate
        let count = Int(buffer.frameLength)
        let strideVal = buffer.stride
        return inspect(
            pointer: samples,
            count: count,
            stride: strideVal,
            sampleRate: rate,
            end: end,
            playbackActive: playbackActive
        )
    }

    /// Inspect a raw Float32 PCM array (e.g., from `AudioCaptureSession` at 16 kHz)
    /// in 10 ms SIMD windows using Accelerate `vDSP_rmsqv`.
    mutating func inspect(
        samples: [Float],
        sampleRate: Double = 16_000,
        end: TimeInterval,
        playbackActive: Bool = false
    ) -> (edges: [Edge], peak: Float) {
        guard !samples.isEmpty else { return ([], 0) }
        return samples.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return ([], 0) }
            return inspect(
                pointer: base,
                count: buf.count,
                stride: 1,
                sampleRate: sampleRate,
                end: end,
                playbackActive: playbackActive
            )
        }
    }

    private mutating func inspect(
        pointer: UnsafePointer<Float>,
        count: Int,
        stride stepStride: Int,
        sampleRate: Double,
        end: TimeInterval,
        playbackActive: Bool
    ) -> (edges: [Edge], peak: Float) {
        guard count > 0, sampleRate > 0 else { return ([], 0) }
        var peak: Float = 0
        let windowSize = max(1, Int(sampleRate / 100.0)) // 10 ms
        var edges: [Edge] = []
        for start in Swift.stride(from: 0, to: count, by: windowSize) {
            let n = min(count - start, windowSize)
            var rms: Float = 0
            vDSP_rmsqv(pointer + start * stepStride, vDSP_Stride(stepStride), &rms, vDSP_Length(n))
            if rms.isFinite {
                peak = max(peak, rms)
            }
            let timestamp = end - Double(count - start - n) / sampleRate
            if let edge = observe(
                rms: rms,
                seconds: Double(n) / sampleRate,
                end: timestamp,
                playbackActive: playbackActive
            ) {
                edges.append(edge)
            }
        }
        return (edges, peak)
    }

    /// +6 dB trailing-syllable guard: returns true if newly arrived
    /// audio jumps at least +6 dB above the quiet baseline captured when a
    /// speculative early transcription started (meaning the user kept talking
    /// and the speculative pass must be discarded).
    static func isTrailingSpeechSpike(rms: Float, baselineRms: Float, minSpeechRms: Float = 0.008) -> Bool {
        guard rms.isFinite, rms >= minSpeechRms else { return false }
        let floorDb = rmsToDbfs(max(baselineRms, 0.001))
        let nowDb = rmsToDbfs(rms)
        return (nowDb - floorDb) >= 6.0
    }
}

/// Objective pre-ASR acoustic gate, dead-silence PCM trimmer, and acoustic-backed
/// marginal-clip hallucination filter for native macOS hands-free mode.
enum HandsFreeAudioGate {
    /// Classic Whisper / Parakeet / Qwen-ASR phantom hallucinations emitted when
    /// transcribing short low-energy room noise, mouse clicks, or speaker reverb.
    /// ONLY applied when objective utterance acoustics are marginal (short voiced
    /// duration or low SNR) — deliberate clear user replies like "Okay" or "Yes"
    /// with strong voiced energy pass straight through.
    private static let marginalHallucinationTokens: Set<String> = [
        "ok", "okay", "k", "yeah", "yea", "yes", "yep", "no", "nope",
        "uh", "um", "uhh", "umm", "hm", "hmm", "mm", "mhm", "huh", "ah", "oh",
        "you", "bye", "goodbye", "thank you", "thanks", "thank you very much",
        "thanks for watching", "thank you for watching", "please subscribe",
        "subtitles by", "music", "applause", "silence",
    ]

    /// Objective acoustic quality gate evaluated BEFORE uploading any audio to ASR.
    static func shouldTranscribe(metrics: UtteranceMetrics) -> Bool {
        if metrics.endedByFlatNoise { return false }
        if metrics.endedByNoiseEscape {
            return metrics.voicedDuration >= 0.30
                && metrics.peakDb >= -32.0
                && metrics.snrDb >= 12.0
        }
        return metrics.voicedDuration >= 0.24
            && metrics.peakDb >= -36.0
            && metrics.snrDb >= 10.0
    }

    /// Trim dead leading/trailing silence down to crisp padding around active
    /// speech frames so ASR engines never hallucinate on long silent tails.
    static func trimSilence(
        pcm16k: [Float],
        noiseFloorDb: Float,
        sampleRate: Double = 16_000,
        leadingPadSec: TimeInterval = 0.18,
        trailingPadSec: TimeInterval = 0.22
    ) -> [Float] {
        guard !pcm16k.isEmpty, sampleRate > 0 else { return [] }
        let windowSize = max(1, Int(sampleRate / 100.0)) // 10 ms
        let activeThresholdDb = max(Float(-46.0), noiseFloorDb + 6.0)
        var firstActive: Int? = nil
        var lastActive: Int? = nil

        pcm16k.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return }
            for start in Swift.stride(from: 0, to: buf.count, by: windowSize) {
                let n = min(buf.count - start, windowSize)
                var rms: Float = 0
                vDSP_rmsqv(base + start, 1, &rms, vDSP_Length(n))
                let db = SpeechBoundary.rmsToDbfs(rms)
                if db >= activeThresholdDb {
                    if firstActive == nil { firstActive = start }
                    lastActive = start + n
                }
            }
        }

        guard let first = firstActive, let last = lastActive, last > first else {
            return []
        }
        let leadSamples = Int(leadingPadSec * sampleRate)
        let trailSamples = Int(trailingPadSec * sampleRate)
        let lo = max(0, first - leadSamples)
        let hi = min(pcm16k.count, last + trailSamples)
        guard hi > lo else { return [] }
        return Array(pcm16k[lo..<hi])
    }

    /// Post-ASR filter combining unconditional non-speech marker rejection with
    /// an acoustic-backed marginal-clip hallucination guard.
    static func shouldAcceptTranscript(_ rawText: String, metrics: UtteranceMetrics) -> Bool {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        // Reject pure bracketed/parenthesized non-speech ASR markers like [BLANK_AUDIO] or (music).
        if (trimmed.hasPrefix("[") && trimmed.hasSuffix("]"))
            || (trimmed.hasPrefix("(") && trimmed.hasSuffix(")")) {
            return false
        }

        let normalized = trimmed.lowercased().unicodeScalars.map { scalar -> Character in
            if CharacterSet.alphanumerics.contains(scalar) || CharacterSet.whitespaces.contains(scalar) {
                return Character(scalar)
            }
            return " "
        }
        let key = String(normalized).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !key.isEmpty else { return false }

        let isMarginalAcoustic = metrics.voicedDuration < 0.45
            || metrics.snrDb < 14.0
            || metrics.peakDb < -28.0
            || metrics.endedByNoiseEscape
        if isMarginalAcoustic && marginalHallucinationTokens.contains(key) {
            return false
        }
        return true
    }
}

/// Syntax-aware dynamic silence endpointing & multilingual stop detection.
enum SpeechEndpointPolicy {
    private static let stopPhrases: Set<String> = [
        "stop", "stop now", "cancel", "cancel that", "stop digby", "please stop",
        "never mind", "nevermind", "abort",
        "arrete", "arrête", "stopp", "para", "detente", "停止", "やめて",
    ]

    private static let trailingContinuationWords: Set<String> = [
        "and", "then", "to", "from", "the", "with", "into", "or", "a", "an",
        "of", "for", "at", "in", "on", "about", "that", "which",
        "um", "uh", "er", "erm", "like", "so", "but",
        // Incomplete reporting / linking / possessive / demonstrative clauses
        // (prevents mid-thought chops like "They said...", "This...", "Session called...")
        "said", "told", "asked", "called", "named", "means", "wants", "needs",
        "is", "was", "are", "were", "have", "has", "had",
        "my", "your", "his", "her", "their", "our",
        "this", "these", "those", "hey", "digby",
    ]

    private static let shortStandaloneHoldWords: Set<String> = [
        "hello", "hi", "wait", "actually", "well", "okay", "ok", "hold", "sorry",
    ]

    private static let bareActionVerbs: Set<String> = [
        "click", "type", "open", "launch", "circle", "drag", "press", "scroll",
        "move", "highlight", "outline", "point", "rewrite", "search", "find",
        "close", "switch", "show", "draw", "select",
    ]

    private static let crispSingleCommandPrefixes: [String] = [
        "scroll ", "page ", "click ", "double click ", "right click ",
        "press ", "open ", "launch ", "close ", "next tab", "previous tab",
        "prev tab", "new tab", "back", "forward", "reload", "refresh",
        "clear", "zoom in", "zoom out", "show numbers", "hide numbers",
        "left half", "right half", "maximize", "center", "again", "a little more",
    ]

    private static func normalizedKey(_ raw: String) -> String {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleaned = lower.unicodeScalars.map { scalar -> Character in
            if CharacterSet.alphanumerics.contains(scalar) || CharacterSet.whitespaces.contains(scalar) {
                return Character(scalar)
            }
            return " "
        }
        return String(cleaned).split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// Instant multilingual stop / cancel check (runs before any LLM call).
    static func isStopCommand(_ raw: String) -> Bool {
        let stripped = stripWakeAddress(raw) ?? raw
        let key = normalizedKey(stripped)
        if stopPhrases.contains(key) { return true }
        let rawKey = normalizedKey(raw)
        return stopPhrases.contains(rawKey)
    }

    /// Strip a leading wake address ("Digby, ...", "Hey Digby ...", "OK Digby ...")
    /// while preserving original capitalization and quoted text.
    static func stripWakeAddress(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let prefixes = ["hey digby", "ok digby", "okay digby", "hi digby", "yo digby", "digby"]
        let lower = trimmed.lowercased()
        for prefix in prefixes {
            guard lower.hasPrefix(prefix) else { continue }
            let suffix = trimmed.dropFirst(prefix.count)
            if let first = suffix.first {
                guard first.isWhitespace || ",.:!?-–—，。！？、".contains(first) else { continue }
            }
            let body = suffix.drop(while: { $0.isWhitespace || ",.:!?-–—，。！？、".contains($0) })
            return String(body)
        }
        return nil
    }

    /// Compute the silence duration (seconds) to wait before closing the turn.
    /// Returns `nil` when syntax indicates the speaker is mid-thought (HOLD!).
    static func silenceDelay(for raw: String, mode: VoiceCaptureMode = .liveCommand) -> TimeInterval? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            // When no streaming/speculative interim text exists yet (e.g. Cloud ASR),
            // wait 1.15 s of silence instead of 0.65 s so natural pauses never chop sentences.
            return mode == .dictation ? 0.95 : 1.15
        }
        let body = (stripWakeAddress(trimmed) ?? trimmed).trimmingCharacters(in: .whitespacesAndNewlines)
        // Standalone wake word ("Digby") — let it settle gently rather than stalling forever.
        if body.isEmpty { return 0.65 }

        // HOLD on trailing comma or colon — speaker is pausing mid-clause.
        if let lastChar = body.last, ",:;—–-".contains(lastChar) {
            return nil
        }

        // HOLD on unclosed quotation marks.
        let quoteCount = body.filter { "\"“”".contains($0) }.count
        if quoteCount % 2 != 0 {
            return nil
        }

        let key = normalizedKey(body)
        let words = key.split(separator: " ").map(String.init)
        guard let lastWord = words.last else { return nil }

        // HOLD on trailing conjunction / preposition / hesitation filler / incomplete clause.
        if trailingContinuationWords.contains(lastWord) {
            return nil
        }

        // HOLD on bare single action verb ("click", "type", "open").
        if words.count == 1 && bareActionVerbs.contains(lastWord) {
            return nil
        }

        // Single-word conversational openers ("Hello?", "Wait") get a generous 1.35 s pause window.
        if words.count == 1 && shortStandaloneHoldWords.contains(lastWord) {
            return 1.35
        }

        // Dictation mode or explicit typing/note command gets a generous 950 ms window.
        if mode == .dictation || key.hasPrefix("type ") || key.hasPrefix("note ") || key.hasPrefix("dictate ") {
            return 0.95
        }

        // Chained commands ("click Save and then press Enter") → 480 ms.
        if key.contains(" then ") || key.contains(" and then ") || body.contains(";") {
            return 0.48
        }

        // Crisp single UI commands → 320 ms.
        if words.count <= 5 && crispSingleCommandPrefixes.contains(where: { key == $0 || key.hasPrefix($0) }) {
            return 0.32
        }

        // Free-form questions or multi-clause requests → 650 ms.
        return 0.65
    }

    /// True when PCM quiet duration has cleared the syntax-aware delay AND the
    /// interim transcript has stopped shifting for `stableFor >= 100 ms`.
    static func isEndpointReady(
        quiet: TimeInterval,
        delay: TimeInterval?,
        stableFor: TimeInterval,
        holding: Bool,
        voiced: Bool,
        hasVoice: Bool
    ) -> Bool {
        guard let delay, !holding, !voiced, hasVoice else { return false }
        return quiet >= delay && stableFor >= 0.10
    }
}

/// Pure utterance coalescer & mid-flight steering classifier for Digby Live.
/// Eliminates fragmented multi-bubble bursts ("This." + "Session under Owner...")
/// and routes follow-ups arriving during an active turn straight to `live_steer`.
struct UtteranceCoalescer {
    enum Decision: Equatable {
        case stop
        case steer(String)
        case holdFragment(combined: String)
        case dispatch(String)
    }

    let coalesceWindowSeconds: TimeInterval
    private var pendingFragment: String? = nil
    private var pendingAt: TimeInterval = 0

    init(coalesceWindowSeconds: TimeInterval = 0.85) {
        self.coalesceWindowSeconds = max(0.15, coalesceWindowSeconds)
    }

    var hasPendingFragment: Bool { pendingFragment != nil }

    mutating func reset() {
        pendingFragment = nil
        pendingAt = 0
    }

    /// Flush any buffered fragment once the brief coalescing window elapses.
    mutating func flushIfReady(at now: TimeInterval) -> String? {
        guard let frag = pendingFragment else { return nil }
        guard (now - pendingAt) >= coalesceWindowSeconds else { return nil }
        pendingFragment = nil
        pendingAt = 0
        return frag
    }

    /// Force-flush any buffered fragment immediately (e.g. timer fired).
    mutating func takePending() -> String? {
        let frag = pendingFragment
        pendingFragment = nil
        pendingAt = 0
        return frag
    }

    /// Classify a finalized spoken utterance:
    ///  - Stop phrases ALWAYS fire `.stop` immediately.
    ///  - Follow-ups while a Live turn is already running fire `.steer(text)`.
    ///  - Very short incomplete fragments (e.g. "This.", "They said", "Hello?")
    ///    hold briefly (`coalesceWindowSeconds`) so an immediately following clause
    ///    merges cleanly into one unified command instead of spawning two turns!
    mutating func ingest(_ rawText: String, at now: TimeInterval, turnRunning: Bool) -> Decision {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .dispatch("") }

        if SpeechEndpointPolicy.isStopCommand(trimmed) {
            reset()
            return .stop
        }

        if turnRunning {
            let combined: String
            if let prev = pendingFragment, (now - pendingAt) <= coalesceWindowSeconds * 2.5 {
                combined = "\(prev) \(trimmed)"
            } else {
                combined = trimmed
            }
            reset()
            return .steer(combined)
        }

        // Merge with an active buffered fragment if within the coalescing window
        if let prev = pendingFragment, (now - pendingAt) <= coalesceWindowSeconds * 2.5 {
            let merged = "\(prev) \(trimmed)"
            pendingFragment = nil
            pendingAt = 0
            if Self.looksLikeIncompleteFragment(merged) {
                pendingFragment = merged
                pendingAt = now
                return .holdFragment(combined: merged)
            }
            return .dispatch(merged)
        }

        if Self.looksLikeIncompleteFragment(trimmed) {
            pendingFragment = trimmed
            pendingAt = now
            return .holdFragment(combined: trimmed)
        }

        reset()
        return .dispatch(trimmed)
    }

    /// True for tiny fragmented openers/clauses ("This.", "They said", "Hello?")
    /// that strongly suggest the speaker paused mid-thought rather than finishing a command.
    static func looksLikeIncompleteFragment(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        // Never hold explicit crisp commands ("scroll down", "stop", "back", "next tab", etc.)
        let words = trimmed.lowercased()
            .unicodeScalars
            .map { CharacterSet.alphanumerics.contains($0) || CharacterSet.whitespaces.contains($0) ? Character($0) : " " }
            .reduce(into: "") { $0.append($1) }
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
        guard !words.isEmpty else { return false }
        if SpeechEndpointPolicy.silenceDelay(for: trimmed, mode: .liveCommand) == nil {
            return true
        }
        if words.count == 1 {
            let singleFragments: Set<String> = [
                "this", "that", "it", "they", "he", "she", "we", "i",
                "hello", "hi", "hey", "wait", "actually", "well", "so", "and", "but",
            ]
            return singleFragments.contains(words[0])
        }
        return false
    }
}

/// Time-range deduplicated hypothesis tracker for streaming recognizers
/// (macOS 26 `SpeechAnalyzer` volatile + finalized updates).
/// Cleared audio ranges can never replay into a subsequent turn.
struct SpeechRanges {
    private struct Piece {
        var start: TimeInterval
        var end: TimeInterval
        var text: String
        var final: Bool
    }

    private var pieces: [Piece] = []
    private var clearedThrough: TimeInterval = 0

    mutating func clear() {
        clearedThrough = max(clearedThrough, pieces.last?.end ?? 0)
        pieces.removeAll(keepingCapacity: true)
    }

    mutating func replace(
        start: TimeInterval,
        end: TimeInterval,
        text: String,
        final: Bool,
        finalizedThrough: TimeInterval = 0
    ) -> (text: String, allFinal: Bool)? {
        guard start.isFinite, end.isFinite, end > start, start >= clearedThrough else { return nil }
        // Never let a late volatile hypothesis overwrite an already-finalized overlapping range.
        guard !pieces.contains(where: { $0.final && $0.start < end && $0.end > start }) else { return nil }
        pieces.removeAll { $0.start < end && $0.end > start }
        pieces.append(Piece(start: start, end: end, text: text, final: final))
        for i in pieces.indices where pieces[i].end <= finalizedThrough {
            pieces[i].final = true
        }
        pieces.sort { $0.start < $1.start }
        let combined = pieces.map(\.text).joined().trimmingCharacters(in: .whitespacesAndNewlines)
        return (combined, pieces.allSatisfy(\.final))
    }
}

/// Capability probe & conditional streaming session for macOS 26 `SpeechAnalyzer`
/// volatile/finalized captions. Guarded behind `canImport(FoundationModels)` so
/// macOS 15 SDK CI builds cleanly while macOS 26 SDK builds unlock real-time
/// streaming captions deduplicated through `SpeechRanges`.
enum StreamingSpeechBridge {
    static var isSpeechAnalyzerSupported: Bool {
        #if canImport(FoundationModels) && canImport(Speech)
        if #available(macOS 26.0, *) {
            return true
        }
        #endif
        return false
    }
}

/// Optional live streaming caption session feeding `SpeechRanges` on macOS 26+
/// (`SpeechAnalyzer` + `SpeechTranscriber`) with zero-overhead no-op fallback
/// on macOS 12–15 SDKs.
final class StreamingSpeechSession {
    var onCaptionUpdate: ((String, Bool) -> Void)?

    private let lock = NSLock()
    private var ranges = SpeechRanges()
    private(set) var isRunning = false

    #if canImport(FoundationModels) && canImport(Speech)
    private var streamContinuation: Any?
    private var analyzerTask: Task<Void, Never>?
    #endif

    @discardableResult
    func start(locale: Locale = Locale(identifier: "en_US")) -> Bool {
        #if canImport(FoundationModels) && canImport(Speech)
        if #available(macOS 26.0, *) {
            stop()
            let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
            lock.lock()
            ranges.clear()
            streamContinuation = continuation
            isRunning = true
            lock.unlock()

            analyzerTask = Task { [weak self] in
                guard let self = self else { return }
                let transcriber = SpeechTranscriber(
                    locale: locale,
                    transcriptionOptions: [],
                    reportingOptions: [.volatileResults],
                    attributeOptions: [.audioTimeRange]
                )
                let analyzer = SpeechAnalyzer(modules: [transcriber])
                do {
                    try await analyzer.start(inputSequence: stream)
                    for try await result in transcriber.results {
                        let text = String(result.text.characters)
                        let range = result.range
                        let startSec = range.start.seconds
                        let endSec = (range.start + range.duration).seconds
                        let isFinal = result.isFinal
                        self.lock.lock()
                        let merged = self.ranges.replace(
                            start: startSec.isFinite ? startSec : 0,
                            end: endSec.isFinite && endSec > startSec ? endSec : (startSec + 0.05),
                            text: text,
                            final: isFinal
                        )
                        self.lock.unlock()
                        if let m = merged, !m.text.isEmpty {
                            self.onCaptionUpdate?(m.text, m.allFinal)
                        }
                    }
                } catch {
                    // Fail open silently: speculative GGUF / Cloud ASR remains primary.
                }
            }
            return true
        }
        #endif
        return false
    }

    func feed(samples16k: [Float]) {
        #if canImport(FoundationModels) && canImport(Speech)
        if #available(macOS 26.0, *) {
            lock.lock()
            let active = isRunning
            let cont = streamContinuation as? AsyncStream<AnalyzerInput>.Continuation
            lock.unlock()
            guard active, let cont = cont,
                  let block = SpeechBlock(samples: samples16k, sampleRate: 16_000, time: ProcessInfo.processInfo.systemUptime)
            else { return }
            cont.yield(AnalyzerInput(buffer: block.buffer))
        }
        #endif
    }

    func clearTurn() {
        lock.lock()
        ranges.clear()
        lock.unlock()
    }

    func stop() {
        lock.lock()
        isRunning = false
        ranges.clear()
        #if canImport(FoundationModels) && canImport(Speech)
        let cont = streamContinuation as? AsyncStream<AnalyzerInput>.Continuation
        streamContinuation = nil
        let t = analyzerTask
        analyzerTask = nil
        #endif
        lock.unlock()
        #if canImport(FoundationModels) && canImport(Speech)
        cont?.finish()
        t?.cancel()
        #endif
    }
}
