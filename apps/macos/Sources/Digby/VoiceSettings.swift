import Cocoa
import Combine
import CoreAudio
import CryptoKit
import Foundation

// ── Hex-compatible Voice Dictation Settings, ASR Model Catalog & History ──────
// Shares the exact GGUF model catalog and on-device settings philosophy as Hex
// (anomalyco/hex + handy-computer/transcribe.cpp): local Metal ASR models,
// automatic reuse of Hex's downloaded models if already present on this Mac,
// on-device Apple Intelligence correction, filler-word removal, spoken
// formatting/symbols, custom vocabulary, word replacements, and local history.

enum DictationShortcut: String, Codable, CaseIterable, Identifiable {
    case optionRight = "right_option"
    case optionLeft = "left_option"
    case optionAny = "any_option"
    case cmdShiftSpace = "cmd_shift_space"
    case ctrlShiftSpace = "ctrl_shift_space"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .optionRight: return "Right Option (⌥)"
        case .optionLeft: return "Left Option (⌥)"
        case .optionAny: return "Option (⌥)"
        case .cmdShiftSpace: return "⇧⌘Space"
        case .ctrlShiftSpace: return "⌃⇧Space"
        }
    }

    var isModifierOnly: Bool {
        switch self {
        case .optionRight, .optionLeft, .optionAny: return true
        case .cmdShiftSpace, .ctrlShiftSpace: return false
        }
    }
}

enum ShortcutMode: String, Codable, CaseIterable, Identifiable {
    case hold = "hold"
    case toggle = "toggle"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .hold: return "Hold to talk"
        case .toggle: return "Tap to start / stop"
        }
    }
}

enum IndicatorPosition: String, Codable, CaseIterable, Identifiable {
    case top = "top"
    case bottom = "bottom"
    case hidden = "hidden"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .top: return "Top of screen"
        case .bottom: return "Bottom of screen"
        case .hidden: return "Hidden"
        }
    }
}

enum RewriteEnginePreference: String, Codable, CaseIterable, Identifiable {
    case auto = "auto"
    case digbyCloud = "digby_cloud"
    case appleIntelligence = "apple_intelligence"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .auto: return "Auto (Digby Cloud + On-Device fallback)"
        case .digbyCloud: return "Digby Cloud"
        case .appleIntelligence: return "On-Device Only (Apple Intelligence)"
        }
    }
}

enum LiveOverlayShortcut: String, Codable, CaseIterable, Identifiable {
    case optionSpace = "option_space"
    case ctrlSpace = "ctrl_space"
    case cmdShiftL = "cmd_shift_l"
    case disabled = "disabled"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .optionSpace: return "Option + Space (⌥Space)"
        case .ctrlSpace: return "Control + Space (⌃Space)"
        case .cmdShiftL: return "⇧⌘L"
        case .disabled: return "Off"
        }
    }
}

enum DefaultLiveMode: String, Codable, CaseIterable, Identifiable {
    case driveWithBackground = "drive_background"
    case backgroundOnly = "background"
    case guideOnly = "guide"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .driveWithBackground: return "Drive + Smart Background (Recommended)"
        case .backgroundOnly: return "Background Only (Keep Cursor Free)"
        case .guideOnly: return "Guide Mode (Visual Arrows & Checklists Only)"
        }
    }
}

struct WordReplacement: Codable, Identifiable, Equatable {
    var id: UUID = UUID()
    var phrase: String
    var replacement: String
}

struct VoiceHistoryEntry: Codable, Identifiable, Equatable {
    var id: UUID = UUID()
    var timestamp: Date
    var modelName: String
    var rawText: String
    var finalText: String
    var cleanupApplied: [String]
    var durationMs: Int
}

struct VoiceSettingsData: Codable, Equatable {
    var modelId: String = "parakeet_unified_en"
    var language: String = "en"
    var customModelPath: String? = nil

    var shortcut: DictationShortcut = .optionAny
    var shortcutMode: ShortcutMode = .hold
    var doubleTapLock: Bool = true
    var inputDeviceUID: String? = nil
    /// Respect the user's macOS System Default microphone by default (including
    /// Bluetooth headsets). Users can still opt in to preferring a wired/built-in mic.
    var avoidBluetoothMic: Bool = false
    var soundEffects: Bool = true
    var soundVolume: Double = 0.5
    var indicatorPosition: IndicatorPosition = .top
    var unloadIdleMinutes: Int = 15
    var autoSendOnShortcut: Bool = false

    // System-wide dictation & voice command rewriting (works in ANY macOS app)
    var globalDictationEnabled: Bool = true
    var voiceCommandsEnabled: Bool = true
    var rewriteEngine: RewriteEnginePreference = .auto

    // On-device correction & cleanup
    var appleIntelligenceCleanup: Bool = true
    var customCleanupPrompt: String = ""
    var removeFillerWords: Bool = true
    var spokenFormatting: Bool = false
    var spokenSymbols: Bool = false
    var vocabulary: [String] = ["Digby"]
    var replacements: [WordReplacement] = []

    // Digby Live overlay, full-duplex speaker AEC, local MCP & local MLX grounding
    var liveOverlayShortcut: LiveOverlayShortcut = .optionSpace
    var defaultLiveMode: DefaultLiveMode = .driveWithBackground
    var speakerFullDuplexAEC: Bool = false
    var localMCPEnabled: Bool = false
    var localGroundingCommand: String = ""

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        modelId = try c.decodeIfPresent(String.self, forKey: .modelId) ?? "parakeet_unified_en"
        language = try c.decodeIfPresent(String.self, forKey: .language) ?? "en"
        customModelPath = try c.decodeIfPresent(String.self, forKey: .customModelPath)
        shortcut = try c.decodeIfPresent(DictationShortcut.self, forKey: .shortcut) ?? .optionAny
        shortcutMode = try c.decodeIfPresent(ShortcutMode.self, forKey: .shortcutMode) ?? .hold
        doubleTapLock = try c.decodeIfPresent(Bool.self, forKey: .doubleTapLock) ?? true
        inputDeviceUID = try c.decodeIfPresent(String.self, forKey: .inputDeviceUID)
        avoidBluetoothMic = try c.decodeIfPresent(Bool.self, forKey: .avoidBluetoothMic) ?? false
        soundEffects = try c.decodeIfPresent(Bool.self, forKey: .soundEffects) ?? true
        soundVolume = try c.decodeIfPresent(Double.self, forKey: .soundVolume) ?? 0.5
        indicatorPosition = try c.decodeIfPresent(IndicatorPosition.self, forKey: .indicatorPosition) ?? .top
        unloadIdleMinutes = try c.decodeIfPresent(Int.self, forKey: .unloadIdleMinutes) ?? 15
        autoSendOnShortcut = try c.decodeIfPresent(Bool.self, forKey: .autoSendOnShortcut) ?? false
        globalDictationEnabled = try c.decodeIfPresent(Bool.self, forKey: .globalDictationEnabled) ?? true
        voiceCommandsEnabled = try c.decodeIfPresent(Bool.self, forKey: .voiceCommandsEnabled) ?? true
        rewriteEngine = try c.decodeIfPresent(RewriteEnginePreference.self, forKey: .rewriteEngine) ?? .auto
        appleIntelligenceCleanup = try c.decodeIfPresent(Bool.self, forKey: .appleIntelligenceCleanup) ?? true
        customCleanupPrompt = try c.decodeIfPresent(String.self, forKey: .customCleanupPrompt) ?? ""
        removeFillerWords = try c.decodeIfPresent(Bool.self, forKey: .removeFillerWords) ?? true
        spokenFormatting = try c.decodeIfPresent(Bool.self, forKey: .spokenFormatting) ?? false
        spokenSymbols = try c.decodeIfPresent(Bool.self, forKey: .spokenSymbols) ?? false
        vocabulary = try c.decodeIfPresent([String].self, forKey: .vocabulary) ?? ["Digby"]
        replacements = try c.decodeIfPresent([WordReplacement].self, forKey: .replacements) ?? []
        liveOverlayShortcut = try c.decodeIfPresent(LiveOverlayShortcut.self, forKey: .liveOverlayShortcut) ?? .optionSpace
        defaultLiveMode = try c.decodeIfPresent(DefaultLiveMode.self, forKey: .defaultLiveMode) ?? .driveWithBackground
        speakerFullDuplexAEC = try c.decodeIfPresent(Bool.self, forKey: .speakerFullDuplexAEC) ?? false
        localMCPEnabled = try c.decodeIfPresent(Bool.self, forKey: .localMCPEnabled) ?? false
        localGroundingCommand = try c.decodeIfPresent(String.self, forKey: .localGroundingCommand) ?? ""
    }
}

// MARK: - Hex GGUF ASR Model Catalog

enum VocabularySupport {
    case prompt
    case bias
    case none
}

struct ASRModelSpec: Identifiable, Equatable {
    let id: String
    let name: String
    let subtitle: String
    let filename: String?         // nil for built-in Apple Speech
    let repository: String?
    let revision: String?
    let expectedBytes: Int64
    let sha256: String?
    let languages: [String]       // ["*"] for all, or ISO codes
    let supportsAutoLanguage: Bool
    let vocabularySupport: VocabularySupport
    let isBuiltIn: Bool

    var downloadURL: URL? {
        guard let repo = repository, let rev = revision, let file = filename else { return nil }
        return URL(string: "https://huggingface.co/\(repo)/resolve/\(rev)/\(file)")
    }

    var formattedSize: String {
        if isBuiltIn { return "Built-in" }
        let gb = Double(expectedBytes) / 1_000_000_000.0
        if gb >= 1.0 { return String(format: "%.2f GB", gb) }
        let mb = Double(expectedBytes) / 1_000_000.0
        return String(format: "%.0f MB", mb)
    }

    static let catalog: [ASRModelSpec] = [
        ASRModelSpec(
            id: "parakeet_unified_en",
            name: "Digby Voice (English)",
            subtitle: "Default · Ultra-fast on-device English dictation",
            filename: "parakeet-unified-en-0.6b-Q8_0.gguf",
            repository: "handy-computer/parakeet-unified-en-0.6b-gguf",
            revision: "7e948f21b7bdbac698d3318db9d350f1096f3b6c",
            expectedBytes: 731_357_568,
            sha256: "4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795",
            languages: ["en"],
            supportsAutoLanguage: false,
            vocabularySupport: .bias,
            isBuiltIn: false
        ),
        ASRModelSpec(
            id: "parakeet_v3",
            name: "Digby Voice (Multilingual)",
            subtitle: "25 European languages · Auto language detection",
            filename: "parakeet-tdt-0.6b-v3-Q8_0.gguf",
            repository: "handy-computer/parakeet-tdt-0.6b-v3-gguf",
            revision: "85ac09ea12fc4b1112fa76810059364bc6adc9de",
            expectedBytes: 739_508_576,
            sha256: "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7",
            languages: ["bg","hr","cs","da","nl","en","et","fi","fr","de","el","hu","it","lv","lt","mt","pl","pt","ro","ru","sk","sl","es","sv","uk"],
            supportsAutoLanguage: true,
            vocabularySupport: .bias,
            isBuiltIn: false
        ),
        ASRModelSpec(
            id: "parakeet_v2",
            name: "Digby Voice (Classic English)",
            subtitle: "Fast & reliable on-device English",
            filename: "parakeet-tdt-0.6b-v2-Q8_0.gguf",
            repository: "handy-computer/parakeet-tdt-0.6b-v2-gguf",
            revision: "07cee0616125a08ef619729bb47f40ef747e4bc4",
            expectedBytes: 729_574_912,
            sha256: "f0d0e99cebb6d3b83f1f7069b82b5d3c2e39a54545b0da039cb4bafd9c4e5caa",
            languages: ["en"],
            supportsAutoLanguage: false,
            vocabularySupport: .bias,
            isBuiltIn: false
        ),
        ASRModelSpec(
            id: "whisper_large_v3_turbo",
            name: "Whisper large-v3-turbo",
            subtitle: "99 languages · Reads custom vocabulary prompt",
            filename: "whisper-large-v3-turbo-Q8_0.gguf",
            repository: "handy-computer/whisper-large-v3-turbo-gguf",
            revision: "d222c9f621c1128299248f2ded4d8a1820519780",
            expectedBytes: 886_381_824,
            sha256: "d5e65f2b0828802ae2c231673d31982cebe3a778c95d9494a9f3efee6bd17448",
            languages: ["*"],
            supportsAutoLanguage: true,
            vocabularySupport: .prompt,
            isBuiltIn: false
        ),
        ASRModelSpec(
            id: "qwen3_asr_06b",
            name: "Qwen3-ASR 0.6B",
            subtitle: "30 languages (incl. CJK & English) · Reads custom vocabulary",
            filename: "Qwen3-ASR-0.6B-Q8_0.gguf",
            repository: "handy-computer/Qwen3-ASR-0.6B-gguf",
            revision: "e4e16599b900eb0cb36e524514756bb92eb092b7",
            expectedBytes: 850_423_456,
            sha256: "f081b2d5e23bd669d92cc331d722a8a0681943b8e6f34b48996fd5c319b5acd8",
            languages: ["zh","en","yue","ar","de","fr","es","pt","id","it","ko","ru","th","vi","ja","tr","hi","ms","nl","sv","da","fi","pl","cs","fil","fa","el","ro","hu","mk"],
            supportsAutoLanguage: true,
            vocabularySupport: .prompt,
            isBuiltIn: false
        ),
        ASRModelSpec(
            id: "cohere_transcribe",
            name: "Cohere Transcribe",
            subtitle: "Lowest word error rate · 14 languages (large download)",
            filename: "cohere-transcribe-03-2026-Q8_0.gguf",
            repository: "handy-computer/cohere-transcribe-03-2026-gguf",
            revision: "dfa4adebb64f3076b7b6b90b721275cc069cb421",
            expectedBytes: 2_410_655_232,
            sha256: "931916663432fd895423a4291a8400221802b288967ca2d435fc5e3141c9e71e",
            languages: ["en","fr","de","es","it","pt","nl","pl","el","ar","ja","zh","vi","ko"],
            supportsAutoLanguage: true,
            vocabularySupport: .none,
            isBuiltIn: false
        ),
        ASRModelSpec(
            id: "sense_voice_small",
            name: "SenseVoice Small",
            subtitle: "Compact & fast · English, Chinese, Japanese, Korean",
            filename: "SenseVoiceSmall-Q8_0.gguf",
            repository: "handy-computer/SenseVoiceSmall-gguf",
            revision: "4a08b8e900b38a977e32eb08d5d0697d6e72ba04",
            expectedBytes: 252_684_608,
            sha256: "6c759ee4c9748c9b3f7a5a60ca74f0f7e685fb9d45d1378fce7cfd62f59adf29",
            languages: ["en","zh","ja","ko","yue"],
            supportsAutoLanguage: true,
            vocabularySupport: .none,
            isBuiltIn: false
        ),
        ASRModelSpec(
            id: "apple_speech",
            name: "Apple Speech (Built-in)",
            subtitle: "macOS native fallback · Zero download",
            filename: nil,
            repository: nil,
            revision: nil,
            expectedBytes: 0,
            sha256: nil,
            languages: ["en"],
            supportsAutoLanguage: false,
            vocabularySupport: .none,
            isBuiltIn: true
        ),
    ]

    static func find(_ id: String) -> ASRModelSpec {
        catalog.first(where: { $0.id == id }) ?? catalog[0]
    }
}

// MARK: - Local Model Storage + Hex Model Reuse + Downloader

enum ModelInstallState: Equatable {
    case builtIn
    case installedDigby(URL)
    case sharedFromHex(URL)
    case notInstalled

    var fileURL: URL? {
        switch self {
        case .installedDigby(let u), .sharedFromHex(let u): return u
        case .builtIn, .notInstalled: return nil
        }
    }

    var isReady: Bool {
        switch self {
        case .builtIn, .installedDigby, .sharedFromHex: return true
        case .notInstalled: return false
        }
    }
}

final class ModelManager: NSObject, ObservableObject, URLSessionDownloadDelegate {
    static let shared = ModelManager()

    @Published private(set) var downloadProgress: [String: Double] = [:]
    @Published private(set) var downloadErrors: [String: String] = [:]
    @Published private(set) var installVersion: Int = 0

    private var activeTasks: [String: URLSessionDownloadTask] = [:]
    private var taskModelIds: [Int: String] = [:]
    private lazy var session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.waitsForConnectivity = true
        return URLSession(configuration: cfg, delegate: self, delegateQueue: .main)
    }()

    var digbyModelsDir: URL {
        let appSup = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        return appSup.appendingPathComponent("Digby/models", isDirectory: true)
    }

    var hexModelsDir: URL {
        let appSup = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        return appSup.appendingPathComponent("Hex/models", isDirectory: true)
    }

    func installState(for spec: ASRModelSpec) -> ModelInstallState {
        if spec.isBuiltIn { return .builtIn }
        guard let filename = spec.filename else { return .notInstalled }
        let digbyPath = digbyModelsDir.appendingPathComponent(filename)
        if isValidModelFile(digbyPath, expectedBytes: spec.expectedBytes) {
            return .installedDigby(digbyPath)
        }
        // Automatically reuse Hex's downloaded GGUF models (read-only) so users
        // who already run Hex never have to download 700+ MB twice. Check both
        // "Hex/models" and lowercase "hex/models" so case-sensitive APFS works too.
        let hexPath = hexModelsDir.appendingPathComponent(filename)
        if isValidModelFile(hexPath, expectedBytes: spec.expectedBytes) {
            return .sharedFromHex(hexPath)
        }
        if let appSup = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            let lowerHexPath = appSup.appendingPathComponent("hex/models", isDirectory: true).appendingPathComponent(filename)
            if isValidModelFile(lowerHexPath, expectedBytes: spec.expectedBytes) {
                return .sharedFromHex(lowerHexPath)
            }
        }
        return .notInstalled
    }

    func resolvedModelURL(for settings: VoiceSettingsData) -> URL? {
        if settings.modelId == "custom", let custom = settings.customModelPath, !custom.isEmpty {
            let u = URL(fileURLWithPath: custom)
            return FileManager.default.fileExists(atPath: u.path) ? u : nil
        }
        let spec = ASRModelSpec.find(settings.modelId)
        return installState(for: spec).fileURL
    }

    private func isValidModelFile(_ url: URL, expectedBytes: Int64) -> Bool {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? Int64 else { return false }
        // Accept exact size or any reasonable non-empty GGUF (>10 MB) in case upstream minor repack differs.
        return size > 10_000_000 && (expectedBytes == 0 || abs(size - expectedBytes) < max(expectedBytes / 5, 50_000_000))
    }

    func download(spec: ASRModelSpec) {
        guard let url = spec.downloadURL, activeTasks[spec.id] == nil else { return }
        downloadErrors[spec.id] = nil
        downloadProgress[spec.id] = 0.001
        let task = session.downloadTask(with: url)
        activeTasks[spec.id] = task
        taskModelIds[task.taskIdentifier] = spec.id
        task.resume()
    }

    func cancelDownload(modelId: String) {
        if let task = activeTasks.removeValue(forKey: modelId) {
            taskModelIds.removeValue(forKey: task.taskIdentifier)
            task.cancel()
        }
        downloadProgress.removeValue(forKey: modelId)
    }

    func deleteDownloadedModel(spec: ASRModelSpec) {
        guard let filename = spec.filename else { return }
        let digbyPath = digbyModelsDir.appendingPathComponent(filename)
        try? FileManager.default.removeItem(at: digbyPath)
        installVersion += 1
    }

    // MARK: - URLSessionDownloadDelegate

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let modelId = taskModelIds[downloadTask.taskIdentifier] else { return }
        let spec = ASRModelSpec.find(modelId)
        let denom = totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : spec.expectedBytes
        if denom > 0 {
            downloadProgress[modelId] = min(0.99, Double(totalBytesWritten) / Double(denom))
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {
        guard let modelId = taskModelIds.removeValue(forKey: downloadTask.taskIdentifier) else { return }
        activeTasks.removeValue(forKey: modelId)
        let spec = ASRModelSpec.find(modelId)
        guard let filename = spec.filename else {
            downloadProgress.removeValue(forKey: modelId)
            return
        }

        // Copy out of URLSession's ephemeral temp path immediately before returning.
        let fm = FileManager.default
        let staging = digbyModelsDir.appendingPathComponent(".\(filename).downloading")
        let dest = digbyModelsDir.appendingPathComponent(filename)
        do {
            try fm.createDirectory(at: digbyModelsDir, withIntermediateDirectories: true)
            if fm.fileExists(atPath: staging.path) { try fm.removeItem(at: staging) }
            try fm.moveItem(at: location, to: staging)
        } catch {
            downloadProgress.removeValue(forKey: modelId)
            downloadErrors[modelId] = "Couldn't save model: \(error.localizedDescription)"
            return
        }

        // Verify SHA-256 on background queue before atomically moving into place.
        let expectedSha = spec.sha256
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var shaOK = true
            if let expected = expectedSha, !expected.isEmpty {
                shaOK = Self.verifySHA256(url: staging, expectedHex: expected)
            }
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.downloadProgress.removeValue(forKey: modelId)
                guard shaOK else {
                    try? fm.removeItem(at: staging)
                    self.downloadErrors[modelId] = "Checksum verification failed — please retry download."
                    return
                }
                do {
                    if fm.fileExists(atPath: dest.path) { try fm.removeItem(at: dest) }
                    try fm.moveItem(at: staging, to: dest)
                    self.installVersion += 1
                } catch {
                    try? fm.removeItem(at: staging)
                    self.downloadErrors[modelId] = "Couldn't install model: \(error.localizedDescription)"
                }
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error = error, let modelId = taskModelIds.removeValue(forKey: task.taskIdentifier) else { return }
        activeTasks.removeValue(forKey: modelId)
        downloadProgress.removeValue(forKey: modelId)
        if (error as NSError).code != NSURLErrorCancelled {
            downloadErrors[modelId] = error.localizedDescription
        }
    }

    private static func verifySHA256(url: URL, expectedHex: String) -> Bool {
        guard let fh = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? fh.close() }
        var hasher = SHA256()
        while autoreleasepool(invoking: {
            let chunk = fh.readData(ofLength: 1024 * 1024)
            if chunk.isEmpty { return false }
            hasher.update(data: chunk)
            return true
        }) {}
        let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        return digest.lowercased() == expectedHex.lowercased()
    }
}

// MARK: - CoreAudio Input Device Enumeration

struct AudioInputDevice: Identifiable, Equatable {
    let id: AudioDeviceID
    let uid: String
    let name: String
    let isBluetooth: Bool
}

enum AudioDeviceCatalog {
    static func inputDevices() -> [AudioInputDevice] {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr,
              size > 0 else { return [] }

        let count = Int(size) / MemoryLayout<AudioDeviceID>.size
        var ids = [AudioDeviceID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else {
            return []
        }

        var result: [AudioInputDevice] = []
        for devID in ids {
            guard hasInputStreams(devID),
                  let uid = stringProperty(devID, selector: kAudioDevicePropertyDeviceUID),
                  let name = stringProperty(devID, selector: kAudioDevicePropertyDeviceNameCFString) else {
                continue
            }
            let transport = transportType(devID)
            let isBT = (transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE)
            result.append(AudioInputDevice(id: devID, uid: uid, name: name, isBluetooth: isBT))
        }
        return result
    }

    static func deviceID(forUID uid: String) -> AudioDeviceID? {
        inputDevices().first(where: { $0.uid == uid })?.id
    }

    private static func isVirtualDevice(_ dev: AudioInputDevice) -> Bool {
        let lower = dev.name.lowercased()
        let virtualMarkers = ["teams", "nomachine", "blackhole", "loopback", "soundflower", "virtual", "vb-cable", "obs"]
        return virtualMarkers.contains(where: { lower.contains($0) })
    }

    static func preferredNonBluetoothDeviceID() -> AudioDeviceID? {
        let physical = inputDevices().filter { !$0.isBluetooth && !isVirtualDevice($0) }
        return physical.first(where: { $0.name.localizedCaseInsensitiveContains("MacBook") || $0.name.localizedCaseInsensitiveContains("Built-in") })?.id
            ?? physical.first?.id
    }

    static func preferredNonBluetoothDeviceUID() -> String? {
        let physical = inputDevices().filter { !$0.isBluetooth && !isVirtualDevice($0) }
        return physical.first(where: { $0.name.localizedCaseInsensitiveContains("MacBook") || $0.name.localizedCaseInsensitiveContains("Built-in") })?.uid
            ?? physical.first?.uid
    }

    static func defaultInputDeviceIsBluetooth() -> Bool {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var devID: AudioDeviceID = 0
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &devID) == noErr else {
            return false
        }
        let t = transportType(devID)
        return t == kAudioDeviceTransportTypeBluetooth || t == kAudioDeviceTransportTypeBluetoothLE
    }

    /// Returns true ONLY when macOS's default audio output device is positively
    /// identified as headphones / earbuds / a headset (3.5 mm headphone jack
    /// `'hdph'`, AirPods, or a named headphone/headset device).
    /// Fail-safe default is `false` (speaker output with acoustic coupling),
    /// ensuring built-in MacBook speakers, monitor speakers, and external desk
    /// speakers are always protected by full speaker echo-gating during TTS.
    static func isDefaultOutputHeadphones() -> Bool {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var devID: AudioDeviceID = 0
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &devID) == noErr,
              devID != 0 else {
            return false
        }

        // Check CoreAudio output data source FourCC: 'hdph' (headphones) vs 'ispk' (internal speakers).
        var srcAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDataSource,
            mScope: kAudioDevicePropertyScopeOutput,
            mElement: kAudioObjectPropertyElementMain
        )
        var dataSource: UInt32 = 0
        var srcSize = UInt32(MemoryLayout<UInt32>.size)
        if AudioObjectGetPropertyData(devID, &srcAddr, 0, nil, &srcSize, &dataSource) == noErr {
            let hdph: UInt32 = 0x68647068 // 'hdph'
            let ispk: UInt32 = 0x6973706B // 'ispk'
            if dataSource == hdph { return true }
            if dataSource == ispk { return false }
        }

        let name = (stringProperty(devID, selector: kAudioDevicePropertyDeviceNameCFString) ?? "").lowercased()
        let speakerMarkers = [
            "speaker", "display", "monitor", "hdmi", "displayport", "tv",
            "soundbar", "homepod", "sonos", "bose soundlink", "jbl ", "boombox",
        ]
        if speakerMarkers.contains(where: { name.contains($0) }) {
            return false
        }
        let headphoneMarkers = [
            "airpods", "headphone", "headset", "earbud", "earphone", "earpods",
            "beats", "wh-1000", "wf-1000", "quietcomfort", "jabra", "plantronics",
            "poly ", "sennheiser", "shokz", "bose nc", "bose qc",
        ]
        if headphoneMarkers.contains(where: { name.contains($0) }) {
            return true
        }
        return false
    }

    private static func hasInputStreams(_ devID: AudioDeviceID) -> Bool {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(devID, &addr, 0, nil, &size) == noErr, size > 0 else { return false }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { raw.deallocate() }
        guard AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, raw) == noErr else { return false }
        let bufList = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
        return bufList.contains(where: { $0.mNumberChannels > 0 })
    }

    private static func stringProperty(_ devID: AudioDeviceID, selector: AudioObjectPropertySelector) -> String? {
        var addr = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        // Use Unmanaged<CFString>? so Swift ARC never double-releases or corrupts
        // the +1 CFStringRef returned out-of-band by CoreAudio C APIs.
        var unmanaged: Unmanaged<CFString>? = nil
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &unmanaged) { ptr in
            AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, ptr)
        }
        guard status == noErr, let cfStr = unmanaged?.takeRetainedValue() else {
            return nil
        }
        return cfStr as String
    }

    private static func transportType(_ devID: AudioDeviceID) -> UInt32 {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyTransportType,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var transport: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        let status = AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, &transport)
        return status == noErr ? transport : 0
    }
}

// MARK: - Observable Settings + History Store

final class VoiceSettingsStore: ObservableObject {
    static let shared = VoiceSettingsStore()

    @Published var settings: VoiceSettingsData {
        didSet {
            guard settings != oldValue else { return }
            saveSettings()
            onSettingsChanged?(settings)
        }
    }

    @Published private(set) var history: [VoiceHistoryEntry] = []

    var onSettingsChanged: ((VoiceSettingsData) -> Void)?

    private var configDir: URL {
        let appSup = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        return appSup.appendingPathComponent("Digby", isDirectory: true)
    }

    private var settingsURL: URL { configDir.appendingPathComponent("voice-settings.json") }
    private var historyURL: URL { configDir.appendingPathComponent("voice-history.json") }

    private init() {
        self.settings = Self.loadSettingsStatic()
        self.history = Self.loadHistoryStatic()
    }

    private static func loadSettingsStatic() -> VoiceSettingsData {
        let appSup = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let url = appSup.appendingPathComponent("Digby/voice-settings.json")
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(VoiceSettingsData.self, from: data) else {
            return VoiceSettingsData()
        }
        return decoded
    }

    private static func loadHistoryStatic() -> [VoiceHistoryEntry] {
        let appSup = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let url = appSup.appendingPathComponent("Digby/voice-history.json")
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode([VoiceHistoryEntry].self, from: data) else {
            return []
        }
        let cutoff = Date().addingTimeInterval(-7 * 86400)
        return decoded.filter { $0.timestamp >= cutoff }
    }

    private func saveSettings() {
        try? FileManager.default.createDirectory(at: configDir, withIntermediateDirectories: true)
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        if let data = try? enc.encode(settings) {
            try? data.write(to: settingsURL, options: .atomic)
        }
    }

    func recordHistory(modelName: String, rawText: String, finalText: String, cleanupApplied: [String], durationMs: Int) {
        let entry = VoiceHistoryEntry(
            timestamp: Date(),
            modelName: modelName,
            rawText: rawText,
            finalText: finalText,
            cleanupApplied: cleanupApplied,
            durationMs: durationMs
        )
        let cutoff = Date().addingTimeInterval(-7 * 86400)
        var next = [entry] + history.filter { $0.timestamp >= cutoff }
        if next.count > 100 { next = Array(next.prefix(100)) }
        history = next
        saveHistory()
    }

    func clearHistory() {
        history = []
        saveHistory()
    }

    private func saveHistory() {
        try? FileManager.default.createDirectory(at: configDir, withIntermediateDirectories: true)
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted]
        if let data = try? enc.encode(history) {
            try? data.write(to: historyURL, options: .atomic)
        }
    }
}
