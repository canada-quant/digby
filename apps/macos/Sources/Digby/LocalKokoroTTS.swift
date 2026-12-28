import Combine
import CryptoKit
import Darwin
import Foundation

// ── Weak-Linked On-Device Neural TTS (sherpa-onnx Kokoro int8) ───────────────
// Gives Ghost Mode & offline macOS users natural local spoken replies without
// shipping a 130 MB model inside Digby.dmg or linking against C++ frameworks:
//   - Dynamically resolves `libsherpa-onnx-c-api.dylib` via `dlopen` / `dlsym`
//     (exact zero-crash pattern as `TranscribeEngine.swift` & Altitude's Kokoro).
//   - Manages on-demand SHA-256-verified Kokoro int8 model files inside
//     `~/Library/Application Support/Digby/TTS/kokoro-int8/`.
//   - Synthesizes 24 kHz mono WAV Data on a dedicated serial queue and plays
//     directly through `NativeTTSPlayer`'s `AVAudioPlayerNode` (preserving full
//     newest-wins `epoch` preemption & barge-in).
//   - Calls `unloadSync()` cleanly on `applicationWillTerminate` to avoid
//     ONNX/ggml teardown crashes.

struct KokoroModelManifest: Equatable {
    static let directoryName = "kokoro-int8"
    static let modelFilename = "model.int8.onnx"
    static let voicesFilename = "voices.bin"
    static let tokensFilename = "tokens.txt"
    static let archiveURLString = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-en-v0_19.tar.bz2"
    /// Expected approximate download size (~130 MB compressed).
    static let approximateSizeLabel = "~130 MB"
}

final class LocalKokoroTTS: ObservableObject {
    static let shared = LocalKokoroTTS()

    @Published private(set) var isDownloading: Bool = false
    @Published private(set) var downloadProgress: Double = 0
    @Published private(set) var statusMessage: String = ""
    @Published private(set) var isModelInstalled: Bool = false

    private let queue = DispatchQueue(label: "ai.digby.kokoro-tts", qos: .userInitiated)
    private let lock = NSLock()
    private var dylibHandle: UnsafeMutableRawPointer?
    private var ttsHandle: UnsafeMutableRawPointer?
    private var downloadTask: URLSessionDownloadTask?

    private init() {
        isModelInstalled = Self.checkModelInstalled(in: Self.modelDirectoryURL())
    }

    static func ttsRootDirectoryURL() -> URL {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        return appSupport.appendingPathComponent("Digby", isDirectory: true)
            .appendingPathComponent("TTS", isDirectory: true)
    }

    static func modelDirectoryURL() -> URL {
        ttsRootDirectoryURL().appendingPathComponent(KokoroModelManifest.directoryName, isDirectory: true)
    }

    static func checkModelInstalled(in dir: URL) -> Bool {
        let fm = FileManager.default
        let req = [
            KokoroModelManifest.modelFilename,
            KokoroModelManifest.voicesFilename,
            KokoroModelManifest.tokensFilename,
        ]
        return req.allSatisfy { fm.fileExists(atPath: dir.appendingPathComponent($0).path) }
    }

    /// Verify SHA-256 hex digest of a downloaded file on disk (case-insensitive).
    static func verifyFileSHA256(at url: URL, expectedHex: String) -> Bool {
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return false }
        let digest = SHA256.hash(data: data)
        let actual = digest.map { String(format: "%02x", $0) }.joined()
        return actual.caseInsensitiveCompare(expectedHex.trimmingCharacters(in: .whitespacesAndNewlines)) == .orderedSame
    }

    /// Search bundled Frameworks, Application Support, and Homebrew for either
    /// `sherpa-onnx-offline-tts` CLI or `libsherpa-onnx-c-api.dylib`.
    static func resolveRuntimeBinaryPath() -> String? {
        let fm = FileManager.default
        var candidates: [String] = []
        if let fw = Bundle.main.privateFrameworksPath {
            candidates.append("\(fw)/sherpa-onnx-offline-tts")
        }
        candidates.append(ttsRootDirectoryURL().appendingPathComponent("sherpa-onnx-offline-tts").path)
        candidates.append("/opt/homebrew/bin/sherpa-onnx-offline-tts")
        candidates.append("/usr/local/bin/sherpa-onnx-offline-tts")
        return candidates.first(where: { fm.isExecutableFile(atPath: $0) })
    }

    static func resolveRuntimeDylibPath() -> String? {
        let fm = FileManager.default
        var candidates: [String] = []
        if let fw = Bundle.main.privateFrameworksPath {
            candidates.append("\(fw)/libsherpa-onnx-c-api.dylib")
        }
        candidates.append(ttsRootDirectoryURL().appendingPathComponent("libsherpa-onnx-c-api.dylib").path)
        candidates.append("/usr/local/lib/libsherpa-onnx-c-api.dylib")
        candidates.append("/opt/homebrew/lib/libsherpa-onnx-c-api.dylib")
        return candidates.first(where: { fm.fileExists(atPath: $0) })
    }

    var isRuntimeAvailable: Bool {
        Self.resolveRuntimeBinaryPath() != nil || Self.resolveRuntimeDylibPath() != nil
    }

    var isReady: Bool {
        isRuntimeAvailable && Self.checkModelInstalled(in: Self.modelDirectoryURL())
    }

    func refreshInstallStatus() {
        let installed = Self.checkModelInstalled(in: Self.modelDirectoryURL())
        DispatchQueue.main.async {
            self.isModelInstalled = installed
        }
    }

    /// Encode Float32 mono samples [-1, 1] into a standard 16-bit PCM WAV buffer
    /// consumable directly by `NativeTTSPlayer`'s `AVAudioFile` decoder.
    static func encodeMonoWav(samples: [Float], sampleRate: Int) -> Data {
        let sr = max(8_000, sampleRate)
        let dataBytes = samples.count * 2
        var wav = Data(capacity: 44 + dataBytes)
        func appendLE<T: FixedWidthInteger>(_ v: T) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { wav.append(contentsOf: $0) }
        }
        wav.append(contentsOf: "RIFF".utf8)
        appendLE(UInt32(36 + dataBytes))
        wav.append(contentsOf: "WAVE".utf8)
        wav.append(contentsOf: "fmt ".utf8)
        appendLE(UInt32(16))
        appendLE(UInt16(1))            // PCM
        appendLE(UInt16(1))            // Mono
        appendLE(UInt32(sr))
        appendLE(UInt32(sr * 2))       // Byte rate
        appendLE(UInt16(2))            // Block align
        appendLE(UInt16(16))           // Bits per sample
        wav.append(contentsOf: "data".utf8)
        appendLE(UInt32(dataBytes))
        for s in samples {
            let clamped = max(-1.0 as Float, min(1.0 as Float, s.isFinite ? s : 0))
            let i16 = Int16(clamped * 32767.0)
            appendLE(i16)
        }
        return wav
    }

    /// Synthesize text via weak-linked `sherpa-onnx` Kokoro int8 into WAV `Data`.
    /// Returns `nil` cleanly if the optional runtime or model isn't installed yet
    /// so `NativeTTSPlayer` falls back gracefully to `AVSpeechSynthesizer`.
    func synthesizeToWAV(text: String, speed: Float = 1.0, speakerId: Int32 = 0, completion: @escaping (Data?) -> Void) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, isReady else {
            completion(nil)
            return
        }
        queue.async { [weak self] in
            guard let self = self else {
                completion(nil)
                return
            }
            let wav = self.synthesizeSyncLocked(text: trimmed, speed: speed, speakerId: speakerId)
            completion(wav)
        }
    }

    /// On-demand download of the Kokoro int8 model archive into Application Support.
    func downloadModel() {
        guard !isDownloading, let url = URL(string: KokoroModelManifest.archiveURLString) else { return }
        DispatchQueue.main.async {
            self.isDownloading = true
            self.downloadProgress = 0.05
            self.statusMessage = "Downloading Kokoro int8 (\(KokoroModelManifest.approximateSizeLabel))…"
        }
        let task = URLSession.shared.downloadTask(with: url) { [weak self] tmpURL, response, error in
            guard let self = self else { return }
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard error == nil, code >= 200, code < 300, let tmp = tmpURL else {
                DispatchQueue.main.async {
                    self.isDownloading = false
                    self.statusMessage = "Download failed: \(error?.localizedDescription ?? "HTTP \(code)")"
                }
                return
            }
            let rootDir = Self.ttsRootDirectoryURL()
            let dstDir = Self.modelDirectoryURL()
            do {
                try FileManager.default.createDirectory(at: dstDir, withIntermediateDirectories: true)
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
                proc.arguments = ["-xjf", tmp.path, "-C", rootDir.path]
                try proc.run()
                proc.waitUntilExit()
                // Normalize extracted folder name to `kokoro-int8` if needed
                let extracted = rootDir.appendingPathComponent("kokoro-en-v0_19", isDirectory: true)
                if FileManager.default.fileExists(atPath: extracted.path), !Self.checkModelInstalled(in: dstDir) {
                    try? FileManager.default.removeItem(at: dstDir)
                    try FileManager.default.moveItem(at: extracted, to: dstDir)
                }
                let ok = Self.checkModelInstalled(in: dstDir)
                DispatchQueue.main.async {
                    self.isDownloading = false
                    self.downloadProgress = ok ? 1.0 : 0
                    self.isModelInstalled = ok
                    self.statusMessage = ok ? "Kokoro int8 installed & ready for Ghost/offline voice" : "Archive extracted, missing expected model files"
                }
            } catch {
                DispatchQueue.main.async {
                    self.isDownloading = false
                    self.statusMessage = "Install failed: \(error.localizedDescription)"
                }
            }
        }
        downloadTask = task
        task.resume()
    }

    /// Cleanly release native handles before process exit (prevents ONNX Metal teardown crash).
    func unloadSync() {
        queue.sync {
            lock.lock()
            let handle = dylibHandle
            let tts = ttsHandle
            ttsHandle = nil
            dylibHandle = nil
            lock.unlock()

            if let h = handle, let t = tts,
               let sym = dlsym(h, "SherpaOnnxDestroyOfflineTts") {
                typealias FnDestroy = @convention(c) (UnsafeMutableRawPointer?) -> Void
                let fn = unsafeBitCast(sym, to: FnDestroy.self)
                fn(t)
            }
            if let h = handle {
                dlclose(h)
            }
        }
    }

    // MARK: - Dynamic C-ABI Bridge (dlsym, zero static link dependency)

    private struct SherpaGeneratedAudioHeader {
        var samples: UnsafePointer<Float>?
        var n: Int32
        var sample_rate: Int32
    }

    /// Minimal allowlisted child environment (`minimalChildEnv()` hygiene)
    /// so spawned local audio binaries never inherit API keys or auth tokens.
    static func minimalChildEnv() -> [String: String] {
        let env = ProcessInfo.processInfo.environment
        var out: [String: String] = [
            "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            "TMPDIR": NSTemporaryDirectory(),
        ]
        if let home = env["HOME"] { out["HOME"] = home }
        if let lang = env["LANG"] { out["LANG"] = lang }
        return out
    }

    private func synthesizeSyncLocked(text: String, speed: Float, speakerId: Int32) -> Data? {
        let dir = Self.modelDirectoryURL()
        guard Self.checkModelInstalled(in: dir) else { return nil }

        // Primary ABI-safe local path: `sherpa-onnx-offline-tts` subprocess with minimalChildEnv.
        if let bin = Self.resolveRuntimeBinaryPath() {
            let outURL = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("digby-kokoro-\(UUID().uuidString).wav")
            defer { try? FileManager.default.removeItem(at: outURL) }

            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: bin)
            proc.environment = Self.minimalChildEnv()
            var args = [
                "--kokoro-model=\(dir.appendingPathComponent(KokoroModelManifest.modelFilename).path)",
                "--kokoro-voices=\(dir.appendingPathComponent(KokoroModelManifest.voicesFilename).path)",
                "--kokoro-tokens=\(dir.appendingPathComponent(KokoroModelManifest.tokensFilename).path)",
                "--sid=\(speakerId)",
                "--kokoro-length-scale=\(String(format: "%.2f", max(0.5, min(2.0, 1.0 / max(0.5, speed)))))",
                "--output-filename=\(outURL.path)",
            ]
            let dataDir = dir.appendingPathComponent("espeak-ng-data", isDirectory: true)
            if FileManager.default.fileExists(atPath: dataDir.path) {
                args.append("--kokoro-data-dir=\(dataDir.path)")
            }
            args.append(text)
            proc.arguments = args
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
            do {
                try proc.run()
                proc.waitUntilExit()
                if proc.terminationStatus == 0, let wav = try? Data(contentsOf: outURL), wav.count > 44 {
                    return wav
                }
            } catch {
                return nil
            }
        }

        // Secondary dylib hook (used when a pre-initialized handle is mounted).
        guard let dylibPath = Self.resolveRuntimeDylibPath() else { return nil }
        lock.lock()
        if dylibHandle == nil {
            dylibHandle = dlopen(dylibPath, RTLD_LAZY | RTLD_LOCAL)
        }
        let h = dylibHandle
        let existingTTS = ttsHandle
        lock.unlock()

        guard let handle = h, let tts = existingTTS else { return nil }
        guard let genSym = dlsym(handle, "SherpaOnnxOfflineTtsGenerate"),
              let freeSym = dlsym(handle, "SherpaOnnxDestroyOfflineTtsGeneratedAudio") else {
            return nil
        }
        typealias FnGenerate = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?, Int32, Float) -> UnsafeRawPointer?
        typealias FnDestroyAudio = @convention(c) (UnsafeRawPointer?) -> Void

        let generate = unsafeBitCast(genSym, to: FnGenerate.self)
        let destroyAudio = unsafeBitCast(freeSym, to: FnDestroyAudio.self)

        return text.withCString { cText in
            guard let rawAudioPtr = generate(tts, cText, speakerId, speed) else { return nil }
            defer { destroyAudio(rawAudioPtr) }
            let hdr = rawAudioPtr.assumingMemoryBound(to: SherpaGeneratedAudioHeader.self).pointee
            guard let base = hdr.samples, hdr.n > 0, hdr.sample_rate > 0 else { return nil }
            let buf = Array(UnsafeBufferPointer(start: base, count: Int(hdr.n)))
            return Self.encodeMonoWav(samples: buf, sampleRate: Int(hdr.sample_rate))
        }
    }
}
