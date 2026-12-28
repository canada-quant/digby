import Darwin
import Foundation

// ── On-Device Local ASR Engine (transcribe.cpp v0.4.2 via Metal GPU) ─────────
// Loads `libtranscribe.dylib` dynamically from Contents/Frameworks/ (bundled by
// build-app.sh) using exact C structs from Vendor/transcribe/transcribe.h.
// Because it uses dlopen, Digby.app launches cleanly even on dev builds without
// the dylibs (gracefully falling back to Apple Speech) and runs Metal-accelerated
// GGUF models on Apple Silicon GPU when present.

final class TranscribeEngine {
    static let shared = TranscribeEngine()

    enum EngineError: LocalizedError {
        case libraryUnavailable
        case modelFileMissing(String)
        case loadFailed(String)
        case transcribeFailed(String)

        var errorDescription: String? {
            switch self {
            case .libraryUnavailable:
                return "Local ASR runtime (libtranscribe.dylib) is not bundled in this build."
            case .modelFileMissing(let name):
                return "Speech model \(name) is not downloaded yet. Open Voice → Dictation Settings to download it."
            case .loadFailed(let msg):
                return "Couldn't load speech model: \(msg)"
            case .transcribeFailed(let msg):
                return "Transcription failed: \(msg)"
            }
        }
    }

    // C function pointer types matching Vendor/transcribe/transcribe.h (v0.4.2)
    private typealias FnInitBackendsDefault = @convention(c) () -> transcribe_status
    private typealias FnModelLoadParamsInit = @convention(c) (UnsafeMutablePointer<transcribe_model_load_params>?) -> Void
    private typealias FnSessionParamsInit = @convention(c) (UnsafeMutablePointer<transcribe_session_params>?) -> Void
    private typealias FnRunParamsInit = @convention(c) (UnsafeMutablePointer<transcribe_run_params>?) -> Void
    private typealias FnModelLoadFile = @convention(c) (UnsafePointer<CChar>?, UnsafePointer<transcribe_model_load_params>?, UnsafeMutablePointer<OpaquePointer?>?) -> transcribe_status
    private typealias FnModelFree = @convention(c) (OpaquePointer?) -> Void
    private typealias FnSessionInit = @convention(c) (OpaquePointer?, UnsafePointer<transcribe_session_params>?, UnsafeMutablePointer<OpaquePointer?>?) -> transcribe_status
    private typealias FnSessionFree = @convention(c) (OpaquePointer?) -> Void
    private typealias FnRun = @convention(c) (OpaquePointer?, UnsafePointer<Float>?, Int32, UnsafePointer<transcribe_run_params>?) -> transcribe_status
    private typealias FnFullText = @convention(c) (OpaquePointer?) -> UnsafePointer<CChar>?
    private typealias FnStatusString = @convention(c) (Int32) -> UnsafePointer<CChar>?
    private typealias FnModelBackend = @convention(c) (OpaquePointer?) -> UnsafePointer<CChar>?
    private typealias FnModelSupports = @convention(c) (OpaquePointer?, transcribe_feature) -> Bool

    private struct Symbols {
        let handle: UnsafeMutableRawPointer
        let initBackendsDefault: FnInitBackendsDefault
        let modelLoadParamsInit: FnModelLoadParamsInit
        let sessionParamsInit: FnSessionParamsInit
        let runParamsInit: FnRunParamsInit
        let modelLoadFile: FnModelLoadFile
        let modelFree: FnModelFree
        let sessionInit: FnSessionInit
        let sessionFree: FnSessionFree
        let run: FnRun
        let fullText: FnFullText
        let statusString: FnStatusString
        let modelBackend: FnModelBackend
        let modelSupports: FnModelSupports?
    }

    private let queue = DispatchQueue(label: "ai.digby.transcribe-engine", qos: .userInitiated)
    private let symbolsLock = NSLock()
    private var symbols: Symbols?
    private var loadedModelPath: String?
    private var loadedModel: OpaquePointer?
    private var loadedSession: OpaquePointer?
    private var loadedBackendName: String = ""
    private var backendsInitialized = false
    private var idleWorkItem: DispatchWorkItem?

    /// Non-blocking library availability check — uses symbolsLock instead of the
    /// model-loading serial queue so preload() never stalls the UI thread.
    var isLibraryAvailable: Bool {
        ensureSymbols() != nil
    }

    var activeBackendName: String {
        queue.sync { loadedBackendName }
    }

    func preload(modelURL: URL, unloadIdleMinutes: Int) {
        queue.async { [weak self] in
            guard let self = self else { return }
            _ = try? self.ensureLoaded(modelURL: modelURL, forceCPU: false)
            self.scheduleIdleUnload(minutes: unloadIdleMinutes)
        }
    }

    func unloadModel() {
        queue.async { [weak self] in
            self?.unloadLocked()
        }
    }

    func unloadModelSync() {
        queue.sync {
            unloadLocked()
        }
    }

    /// Transcribe 16 kHz mono Float32 PCM audio on the serial engine queue.
    func transcribe(
        pcm16k: [Float],
        modelURL: URL,
        language: String,
        vocabulary: [String],
        vocabularySupport: VocabularySupport,
        unloadIdleMinutes: Int,
        completion: @escaping (Result<(text: String, elapsedMs: Int), Error>) -> Void
    ) {
        queue.async { [weak self] in
            guard let self = self else { return }
            let t0 = CFAbsoluteTimeGetCurrent()
            do {
                guard let sym = self.ensureSymbols() else {
                    throw EngineError.libraryUnavailable
                }
                guard FileManager.default.fileExists(atPath: modelURL.path) else {
                    throw EngineError.modelFileMissing(modelURL.lastPathComponent)
                }
                guard !pcm16k.isEmpty else {
                    DispatchQueue.main.async { completion(.success(("", 0))) }
                    return
                }

                let text = try self.runWithFallback(
                    sym: sym,
                    pcm16k: pcm16k,
                    modelURL: modelURL,
                    language: language,
                    vocabulary: vocabulary,
                    vocabularySupport: vocabularySupport
                )
                self.scheduleIdleUnload(minutes: unloadIdleMinutes)
                let elapsed = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
                DispatchQueue.main.async { completion(.success((text, elapsed))) }
            } catch {
                DispatchQueue.main.async { completion(.failure(error)) }
            }
        }
    }

    // MARK: - Internal (serial queue only)

    private func runWithFallback(
        sym: Symbols,
        pcm16k: [Float],
        modelURL: URL,
        language: String,
        vocabulary: [String],
        vocabularySupport: VocabularySupport
    ) throws -> String {
        let session = try ensureLoaded(modelURL: modelURL, forceCPU: false)
        let status = invokeRun(
            sym: sym,
            session: session,
            pcm16k: pcm16k,
            language: language,
            vocabulary: vocabulary,
            vocabularySupport: vocabularySupport
        )
        if status == TRANSCRIBE_ERR_BACKEND {
            // Per transcribe.h contract: reload on CPU and retry once.
            unloadLocked()
            let cpuSession = try ensureLoaded(modelURL: modelURL, forceCPU: true)
            let retryStatus = invokeRun(
                sym: sym,
                session: cpuSession,
                pcm16k: pcm16k,
                language: language,
                vocabulary: vocabulary,
                vocabularySupport: vocabularySupport
            )
            guard retryStatus == TRANSCRIBE_OK else {
                throw EngineError.transcribeFailed(statusDescription(sym, retryStatus))
            }
            return readFullText(sym, session: cpuSession)
        }
        guard status == TRANSCRIBE_OK || status == TRANSCRIBE_ERR_OUTPUT_TRUNCATED || status == TRANSCRIBE_ERR_OUTPUT_REPETITION else {
            throw EngineError.transcribeFailed(statusDescription(sym, status))
        }
        return readFullText(sym, session: session)
    }

    private func invokeRun(
        sym: Symbols,
        session: OpaquePointer,
        pcm16k: [Float],
        language: String,
        vocabulary: [String],
        vocabularySupport: VocabularySupport
    ) -> transcribe_status {
        var params = transcribe_run_params()
        sym.runParamsInit(&params)
        params.timestamps = TRANSCRIBE_TIMESTAMPS_NONE

        // Keep C strings alive for the duration of transcribe_run.
        let langCStr: [CChar]? = (language.isEmpty || language == "auto") ? nil : Array(language.utf8CString)
        let cleanedVocab = vocabulary.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let promptCStr: [CChar]? = (vocabularySupport == .prompt && !cleanedVocab.isEmpty)
            ? Array(cleanedVocab.joined(separator: ", ").utf8CString)
            : nil

        // Allocate C string array for vocabulary bias ONLY when the loaded model supports it.
        var vocabDupPtrs: [UnsafeMutablePointer<CChar>] = []
        var vocabConstPtrs: [UnsafePointer<CChar>?] = []
        let modelSupportsVocab: Bool
        if let m = loadedModel, let fn = sym.modelSupports {
            modelSupportsVocab = fn(m, TRANSCRIBE_FEATURE_VOCABULARY)
        } else {
            modelSupportsVocab = (vocabularySupport == .prompt)
        }
        if vocabularySupport != .none && modelSupportsVocab && !cleanedVocab.isEmpty {
            for term in cleanedVocab {
                if let dup = strdup(term) {
                    vocabDupPtrs.append(dup)
                    vocabConstPtrs.append(UnsafePointer(dup))
                }
            }
        }
        defer {
            for p in vocabDupPtrs { free(p) }
        }

        let sanitizedPCM = pcm16k.map { $0.isFinite ? max(-1.0, min(1.0, $0)) : 0.0 }

        return sanitizedPCM.withUnsafeBufferPointer { pcmBuf in
            func callWithPointers(langPtr: UnsafePointer<CChar>?, promptPtr: UnsafePointer<CChar>?) -> transcribe_status {
                params.language = langPtr
                params.prompt = promptPtr
                if !vocabConstPtrs.isEmpty {
                    return vocabConstPtrs.withUnsafeBufferPointer { vBuf in
                        params.vocabulary = vBuf.baseAddress
                        params.n_vocabulary = Int32(vocabConstPtrs.count)
                        return sym.run(session, pcmBuf.baseAddress, Int32(pcmBuf.count), &params)
                    }
                }
                return sym.run(session, pcmBuf.baseAddress, Int32(pcmBuf.count), &params)
            }

            if let l = langCStr, let p = promptCStr {
                return l.withUnsafeBufferPointer { lb in
                    p.withUnsafeBufferPointer { pb in
                        callWithPointers(langPtr: lb.baseAddress, promptPtr: pb.baseAddress)
                    }
                }
            } else if let l = langCStr {
                return l.withUnsafeBufferPointer { lb in
                    callWithPointers(langPtr: lb.baseAddress, promptPtr: nil)
                }
            } else if let p = promptCStr {
                return p.withUnsafeBufferPointer { pb in
                    callWithPointers(langPtr: nil, promptPtr: pb.baseAddress)
                }
            } else {
                return callWithPointers(langPtr: nil, promptPtr: nil)
            }
        }
    }

    private func readFullText(_ sym: Symbols, session: OpaquePointer) -> String {
        guard let cstr = sym.fullText(session) else { return "" }
        return String(cString: cstr).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func ensureLoaded(modelURL: URL, forceCPU: Bool) throws -> OpaquePointer {
        guard let sym = ensureSymbols() else { throw EngineError.libraryUnavailable }
        if !backendsInitialized {
            _ = sym.initBackendsDefault()
            backendsInitialized = true
        }
        if !forceCPU, loadedModelPath == modelURL.path, let session = loadedSession {
            return session
        }

        unloadLocked()

        var loadParams = transcribe_model_load_params()
        sym.modelLoadParamsInit(&loadParams)
        loadParams.backend = forceCPU ? TRANSCRIBE_BACKEND_CPU : TRANSCRIBE_BACKEND_AUTO
        loadParams.no_mmap = false

        var modelPtr: OpaquePointer?
        let loadStatus = modelURL.path.withCString { pathPtr in
            sym.modelLoadFile(pathPtr, &loadParams, &modelPtr)
        }
        guard loadStatus == TRANSCRIBE_OK, let model = modelPtr else {
            throw EngineError.loadFailed(statusDescription(sym, loadStatus))
        }

        var sessionParams = transcribe_session_params()
        sym.sessionParamsInit(&sessionParams)
        sessionParams.n_threads = 0 // library auto-selects optimal thread count

        var sessionPtr: OpaquePointer?
        let sessStatus = sym.sessionInit(model, &sessionParams, &sessionPtr)
        guard sessStatus == TRANSCRIBE_OK, let session = sessionPtr else {
            sym.modelFree(model)
            throw EngineError.loadFailed(statusDescription(sym, sessStatus))
        }

        loadedModel = model
        loadedSession = session
        loadedModelPath = modelURL.path
        if let b = sym.modelBackend(model) {
            loadedBackendName = String(cString: b)
        }
        return session
    }

    private func unloadLocked() {
        idleWorkItem?.cancel()
        idleWorkItem = nil
        guard let sym = symbols else { return }
        if let s = loadedSession {
            sym.sessionFree(s)
            loadedSession = nil
        }
        if let m = loadedModel {
            sym.modelFree(m)
            loadedModel = nil
        }
        loadedModelPath = nil
        loadedBackendName = ""
    }

    private func scheduleIdleUnload(minutes: Int) {
        idleWorkItem?.cancel()
        idleWorkItem = nil
        guard minutes > 0 else { return }
        let item = DispatchWorkItem { [weak self] in
            self?.unloadLocked()
        }
        idleWorkItem = item
        queue.asyncAfter(deadline: .now() + TimeInterval(minutes * 60), execute: item)
    }

    private func statusDescription(_ sym: Symbols, _ status: transcribe_status) -> String {
        if let c = sym.statusString(Int32(status.rawValue)) {
            return String(cString: c)
        }
        return "error \(status.rawValue)"
    }

    private func ensureSymbols() -> Symbols? {
        symbolsLock.lock()
        defer { symbolsLock.unlock() }
        if let existing = symbols { return existing }

        var candidates: [String] = []
        if let envDir = ProcessInfo.processInfo.environment["DIGBY_TRANSCRIBE_LIB_DIR"], !envDir.isEmpty {
            candidates.append((envDir as NSString).appendingPathComponent("libtranscribe.dylib"))
        }
        if let fw = Bundle.main.privateFrameworksPath {
            candidates.append((fw as NSString).appendingPathComponent("libtranscribe.dylib"))
        }
        if let execURL = Bundle.main.executableURL {
            let siblingFW = execURL.deletingLastPathComponent()
                .deletingLastPathComponent()
                .appendingPathComponent("Frameworks/libtranscribe.dylib").path
            candidates.append(siblingFW)
        }

        for path in candidates where FileManager.default.fileExists(atPath: path) {
            guard let handle = dlopen(path, RTLD_NOW | RTLD_LOCAL) else { continue }
            func loadSym<T>(_ name: String) -> T? {
                guard let ptr = dlsym(handle, name) else { return nil }
                return unsafeBitCast(ptr, to: T.self)
            }
            if let fInit: FnInitBackendsDefault = loadSym("transcribe_init_backends_default"),
               let fModelParams: FnModelLoadParamsInit = loadSym("transcribe_model_load_params_init"),
               let fSessParams: FnSessionParamsInit = loadSym("transcribe_session_params_init"),
               let fRunParams: FnRunParamsInit = loadSym("transcribe_run_params_init"),
               let fLoad: FnModelLoadFile = loadSym("transcribe_model_load_file"),
               let fModelFree: FnModelFree = loadSym("transcribe_model_free"),
               let fSessInit: FnSessionInit = loadSym("transcribe_session_init"),
               let fSessFree: FnSessionFree = loadSym("transcribe_session_free"),
               let fRun: FnRun = loadSym("transcribe_run"),
               let fText: FnFullText = loadSym("transcribe_full_text"),
               let fStatus: FnStatusString = loadSym("transcribe_status_string"),
               let fBackend: FnModelBackend = loadSym("transcribe_model_backend") {
                let fSupports: FnModelSupports? = loadSym("transcribe_model_supports")
                let loaded = Symbols(
                    handle: handle,
                    initBackendsDefault: fInit,
                    modelLoadParamsInit: fModelParams,
                    sessionParamsInit: fSessParams,
                    runParamsInit: fRunParams,
                    modelLoadFile: fLoad,
                    modelFree: fModelFree,
                    sessionInit: fSessInit,
                    sessionFree: fSessFree,
                    run: fRun,
                    fullText: fText,
                    statusString: fStatus,
                    modelBackend: fBackend,
                    modelSupports: fSupports
                )
                symbols = loaded
                return loaded
            }
            dlclose(handle)
        }
        return nil
    }
}
