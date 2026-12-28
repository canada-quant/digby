import Cocoa
import SwiftUI

// ── Native Hex-Style Voice Dictation Settings Window ─────────────────────────
// Hosted in an NSWindow via NSHostingController so it integrates natively with
// macOS (⌘, / Voice → Dictation Settings…). Mirrors Hex's clean tabbed layout:
// General · Models · Correction · Vocabulary · History.

final class VoiceSettingsWindowController {
    static let shared = VoiceSettingsWindowController()
    private var window: NSWindow?

    var onInsertFromHistory: ((String) -> Void)?

    func show() {
        if let existing = window {
            existing.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let rootView = VoiceSettingsRootView(
            store: VoiceSettingsStore.shared,
            modelManager: ModelManager.shared,
            onInsertText: { [weak self] text in
                self?.onInsertFromHistory?(text)
            }
        )
        let hosting = NSHostingController(rootView: rootView)
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 680, height: 540),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "Digby Voice Dictation Settings"
        win.minSize = NSSize(width: 600, height: 460)
        win.contentViewController = hosting
        win.center()
        win.isReleasedWhenClosed = false
        self.window = win
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
}

private enum SettingsTab: String, CaseIterable, Identifiable {
    case general = "General"
    case live = "Digby Live"
    case models = "Models"
    case correction = "Correction"
    case vocabulary = "Vocabulary"
    case history = "History"

    var id: String { rawValue }

    var symbol: String {
        switch self {
        case .general: return "slider.horizontal.3"
        case .live: return "sparkles"
        case .models: return "cpu"
        case .correction: return "wand.and.stars"
        case .vocabulary: return "text.book.closed"
        case .history: return "clock.arrow.circlepath"
        }
    }
}

private struct VoiceSettingsRootView: View {
    @ObservedObject var store: VoiceSettingsStore
    @ObservedObject var modelManager: ModelManager
    var onInsertText: (String) -> Void

    @State private var selectedTab: SettingsTab = .general

    var body: some View {
        HStack(spacing: 0) {
            // Left sidebar nav (Hex style)
            VStack(alignment: .leading, spacing: 4) {
                Text("Voice Dictation")
                    .font(.headline)
                    .padding(.horizontal, 12)
                    .padding(.top, 14)
                    .padding(.bottom, 8)

                ForEach(SettingsTab.allCases) { tab in
                    Button(action: { selectedTab = tab }) {
                        HStack(spacing: 8) {
                            Image(systemName: tab.symbol)
                                .frame(width: 18)
                            Text(tab.rawValue)
                                .font(.system(size: 13, weight: selectedTab == tab ? .semibold : .regular))
                            Spacer()
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(selectedTab == tab ? Color.accentColor.opacity(0.16) : Color.clear)
                        .foregroundColor(selectedTab == tab ? .accentColor : .primary)
                        .cornerRadius(7)
                    }
                    .buttonStyle(.plain)
                    .padding(.horizontal, 8)
                }
                Spacer()

                // Engine footer badge
                VStack(alignment: .leading, spacing: 2) {
                    Text("On-Device Engine")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                    Text(TranscribeEngine.shared.isLibraryAvailable ? "Digby Voice · Metal" : "Apple Speech")
                        .font(.caption)
                        .fontWeight(.medium)
                }
                .padding(12)
            }
            .frame(width: 168)
            .background(Color(NSColor.controlBackgroundColor))

            Divider()

            // Main content pane
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    switch selectedTab {
                    case .general:
                        GeneralSettingsTab(store: store)
                    case .live:
                        DigbyLiveSettingsTab(store: store)
                    case .models:
                        ModelsSettingsTab(store: store, modelManager: modelManager)
                    case .correction:
                        CorrectionSettingsTab(store: store)
                    case .vocabulary:
                        VocabularySettingsTab(store: store)
                    case .history:
                        HistorySettingsTab(store: store, onInsertText: onInsertText)
                    }
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(Color(NSColor.windowBackgroundColor))
        }
    }
}

// MARK: - General Tab

private struct GeneralSettingsTab: View {
    @ObservedObject var store: VoiceSettingsStore
    @State private var inputDevices: [AudioInputDevice] = AudioDeviceCatalog.inputDevices()
    @State private var axTrusted: Bool = SystemDictation.isAccessibilityTrusted
    @State private var calTier: Int = CalendarBridge.authorizationTier()

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("General")
                .font(.title2.bold())

            GroupBox("System-Wide Dictation & Voice Commands") {
                VStack(alignment: .leading, spacing: 10) {
                    Toggle("Dictate at the cursor in any macOS app", isOn: $store.settings.globalDictationEnabled)
                    Toggle("Rewrite & voice commands (highlight text or say \"Digby, …\")", isOn: $store.settings.voiceCommandsEnabled)
                    if store.settings.voiceCommandsEnabled {
                        Picker("Rewrite engine:", selection: $store.settings.rewriteEngine) {
                            ForEach(RewriteEnginePreference.allCases) { eng in
                                Text(eng.label).tag(eng)
                            }
                        }
                    }

                    Divider()

                    HStack(spacing: 8) {
                        Circle()
                            .fill(axTrusted ? Color.green : Color.orange)
                            .frame(width: 8, height: 8)
                        Text(axTrusted
                             ? "Accessibility granted — Digby can paste and rewrite directly at the cursor in any app."
                             : "Accessibility permission lets Digby paste and rewrite directly in other apps (without it, transcripts copy to your clipboard).")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        Spacer()
                        if !axTrusted {
                            Button("Grant Access…") {
                                PermissionHelper.shared.request(.accessibility)
                                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                                    axTrusted = SystemDictation.isAccessibilityTrusted
                                }
                            }
                            .controlSize(.small)
                        }
                        Button("Check") {
                            axTrusted = SystemDictation.isAccessibilityTrusted
                            calTier = CalendarBridge.authorizationTier()
                        }
                        .controlSize(.small)
                    }

                    HStack(spacing: 8) {
                        let calGranted = (calTier == 3 || calTier == 5)
                        Circle()
                            .fill(calGranted ? Color.green : Color.orange)
                            .frame(width: 8, height: 8)
                        Text(calGranted
                             ? "Calendars Full Access granted — Digby can read your Mac Calendar events."
                             : (calTier == 4
                                ? "Calendars is set to Add-Only — switch Digby to Full Access in System Settings → Calendars."
                                : "Calendars access lets Digby read your Mac Calendar events (triggers the native macOS permission dialog)."))
                            .font(.caption)
                            .foregroundColor(.secondary)
                        Spacer()
                        if !calGranted {
                            Button("Grant Access…") {
                                CalendarBridge.shared.requestFullAccess(openSettingsIfDenied: true) { _, tier in
                                    calTier = tier
                                }
                            }
                            .controlSize(.small)
                        }
                        Button("Check") {
                            calTier = CalendarBridge.authorizationTier()
                        }
                        .controlSize(.small)
                    }

                    Text("Examples: highlight text in Mail, Slack, Notes, or Chrome and say \"make this more concise\", \"fix grammar\", or \"translate to French\" — or anywhere, say \"Digby, write a quick follow-up email…\".")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
                .padding(8)
            }
            .onAppear {
                axTrusted = SystemDictation.isAccessibilityTrusted
                calTier = CalendarBridge.authorizationTier()
            }

            GroupBox("Dictation Shortcut") {
                VStack(alignment: .leading, spacing: 10) {
                    Picker("Shortcut:", selection: $store.settings.shortcut) {
                        ForEach(DictationShortcut.allCases) { s in
                            Text(s.label).tag(s)
                        }
                    }
                    Picker("Shortcut mode:", selection: $store.settings.shortcutMode) {
                        ForEach(ShortcutMode.allCases) { m in
                            Text(m.label).tag(m)
                        }
                    }
                    .pickerStyle(.segmented)

                    Toggle("Double-tap shortcut to lock hands-free recording", isOn: $store.settings.doubleTapLock)
                    Toggle("Auto-send message on shortcut release (Push-to-Talk)", isOn: $store.settings.autoSendOnShortcut)
                    Text("The composer microphone button always inserts into the draft for editing. Press Esc anytime to cancel recording.")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
                .padding(8)
            }

            GroupBox("Microphone") {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Picker("Input device:", selection: Binding(
                            get: { store.settings.inputDeviceUID ?? "" },
                            set: { store.settings.inputDeviceUID = $0.isEmpty ? nil : $0 }
                        )) {
                            Text("System Default").tag("")
                            ForEach(inputDevices) { dev in
                                Text(dev.isBluetooth ? "\(dev.name) (Bluetooth)" : dev.name).tag(dev.uid)
                            }
                        }
                        Button("Refresh") {
                            inputDevices = AudioDeviceCatalog.inputDevices()
                        }
                    }
                    Toggle("Avoid Bluetooth microphone when using System Default (keeps audio quality high)", isOn: $store.settings.avoidBluetoothMic)
                }
                .padding(8)
            }

            GroupBox("Feedback & Memory") {
                VStack(alignment: .leading, spacing: 10) {
                    Picker("Floating indicator:", selection: $store.settings.indicatorPosition) {
                        ForEach(IndicatorPosition.allCases) { p in
                            Text(p.label).tag(p)
                        }
                    }
                    Toggle("Play start / stop sound effects", isOn: $store.settings.soundEffects)
                    if store.settings.soundEffects {
                        HStack {
                            Text("Sound volume")
                                .font(.caption)
                                .foregroundColor(.secondary)
                            Slider(value: $store.settings.soundVolume, in: 0.1...1.0)
                        }
                    }
                    Picker("Unload model when idle:", selection: $store.settings.unloadIdleMinutes) {
                        Text("Never").tag(0)
                        Text("5 minutes").tag(5)
                        Text("15 minutes").tag(15)
                        Text("30 minutes").tag(30)
                        Text("60 minutes").tag(60)
                    }
                }
                .padding(8)
            }
        }
    }
}

// MARK: - Models Tab

private struct ModelsSettingsTab: View {
    @ObservedObject var store: VoiceSettingsStore
    @ObservedObject var modelManager: ModelManager

    private let languageChoices: [(code: String, label: String)] = [
        ("auto", "Auto-detect"),
        ("en", "English"),
        ("es", "Spanish"),
        ("fr", "French"),
        ("de", "German"),
        ("it", "Italian"),
        ("pt", "Portuguese"),
        ("nl", "Dutch"),
        ("ja", "Japanese"),
        ("zh", "Chinese"),
        ("ko", "Korean"),
        ("ru", "Russian"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("On-Device Speech Models")
                        .font(.title2.bold())
                    Text("Runs locally on Apple Silicon Metal for private, instant dictation. Compatible local GGUF models already on this Mac are reused automatically.")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
                Spacer()
                Button("Import GGUF…") { importCustomGGUF() }
            }

            HStack {
                Picker("Spoken language:", selection: $store.settings.language) {
                    ForEach(languageChoices, id: \.code) { item in
                        Text(item.label).tag(item.code)
                    }
                }
                .frame(maxWidth: 260)
                Spacer()
            }

            // Custom GGUF row if configured
            if let custom = store.settings.customModelPath, !custom.isEmpty {
                GroupBox {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Custom GGUF: \(URL(fileURLWithPath: custom).lastPathComponent)")
                                .font(.headline)
                            Text(custom)
                                .font(.caption)
                                .foregroundColor(.secondary)
                                .lineLimit(1)
                        }
                        Spacer()
                        if store.settings.modelId == "custom" {
                            Text("Active")
                                .font(.caption.bold())
                                .foregroundColor(.accentColor)
                        } else {
                            Button("Use") { store.settings.modelId = "custom" }
                        }
                    }
                    .padding(4)
                }
            }

            // Catalog list
            let _ = modelManager.installVersion // subscribe to install state changes
            ForEach(ASRModelSpec.catalog) { spec in
                let install = modelManager.installState(for: spec)
                let progress = modelManager.downloadProgress[spec.id]
                let err = modelManager.downloadErrors[spec.id]
                let isSelected = store.settings.modelId == spec.id

                GroupBox {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .center, spacing: 10) {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(spec.name)
                                        .font(.system(size: 13.5, weight: .semibold))
                                    Text(spec.formattedSize)
                                        .font(.caption2)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Color.secondary.opacity(0.14))
                                        .cornerRadius(4)
                                    if case .sharedFromHex = install {
                                        Text("Ready (Local)")
                                            .font(.caption2.bold())
                                            .foregroundColor(.green)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(Color.green.opacity(0.14))
                                            .cornerRadius(4)
                                    }
                                }
                                Text(spec.subtitle)
                                    .font(.caption)
                                    .foregroundColor(.secondary)
                            }
                            Spacer()

                            if let p = progress {
                                HStack(spacing: 8) {
                                    ProgressView(value: p)
                                        .frame(width: 90)
                                    Text("\(Int(p * 100))%")
                                        .font(.caption.monospacedDigit())
                                    Button("Cancel") {
                                        modelManager.cancelDownload(modelId: spec.id)
                                    }
                                }
                            } else if install.isReady {
                                if isSelected {
                                    Label("Active", systemImage: "checkmark.circle.fill")
                                        .font(.caption.bold())
                                        .foregroundColor(.accentColor)
                                } else {
                                    Button("Use") {
                                        store.settings.modelId = spec.id
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.small)
                                }
                                if case .installedDigby = install {
                                    Button(role: .destructive) {
                                        if isSelected { store.settings.modelId = "apple_speech" }
                                        modelManager.deleteDownloadedModel(spec: spec)
                                    } label: {
                                        Image(systemName: "trash")
                                    }
                                    .buttonStyle(.borderless)
                                    .help("Delete downloaded model")
                                }
                            } else {
                                Button("Download") {
                                    modelManager.download(spec: spec)
                                }
                                .controlSize(.small)
                            }
                        }

                        if let err = err {
                            Text(err)
                                .font(.caption)
                                .foregroundColor(.red)
                        }
                    }
                    .padding(4)
                }
            }
        }
    }

    private func importCustomGGUF() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Select GGUF Model"
        if panel.runModal() == .OK, let url = panel.url {
            store.settings.customModelPath = url.path
            store.settings.modelId = "custom"
        }
    }
}

// MARK: - Correction & Cleanup Tab

private struct CorrectionSettingsTab: View {
    @ObservedObject var store: VoiceSettingsStore
    @State private var sampleInput = "Um, let's ship dig be on tuesday, no wait, wednesday new line thanks"
    @State private var sampleOutput = ""
    @State private var sampleSteps: [String] = []
    @State private var runningSample = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("On-Device Correction & Cleanup")
                .font(.title2.bold())

            GroupBox("On-Device AI Dictation Correction") {
                VStack(alignment: .leading, spacing: 8) {
                    Toggle("Clean up dictations with Apple Intelligence (on-device)", isOn: $store.settings.appleIntelligenceCleanup)
                    HStack(spacing: 6) {
                        Circle()
                            .fill(AppleIntelligenceCleaner.isAvailable ? Color.green : Color.orange)
                            .frame(width: 8, height: 8)
                        Text(AppleIntelligenceCleaner.availabilityLabel)
                            .font(.caption)
                            .foregroundColor(.secondary)
                    }
                    Text("Fixes misheard words using context, resolves spoken self-corrections (\"tuesday, no wait, wednesday\" → \"wednesday\"), and preserves your wording, numbers, and intent. Falls back safely if unavailable.")
                        .font(.caption)
                        .foregroundColor(.secondary)

                    Text("Optional custom cleanup preference:")
                        .font(.caption.bold())
                        .padding(.top, 4)
                    TextField("e.g. Use concise technical punctuation", text: $store.settings.customCleanupPrompt)
                        .textFieldStyle(.roundedBorder)
                }
                .padding(8)
            }

            GroupBox("Deterministic Cleanups") {
                VStack(alignment: .leading, spacing: 8) {
                    Toggle("Remove filler words (um, uh, erm, er, ah)", isOn: $store.settings.removeFillerWords)
                    Toggle("Spoken formatting (\"new line\", \"new paragraph\", \"open/close quote\")", isOn: $store.settings.spokenFormatting)
                    Toggle("Spoken punctuation & symbols (\"comma\", \"period\", \"underscore\", \"hashtag\")", isOn: $store.settings.spokenSymbols)
                }
                .padding(8)
            }

            GroupBox("Try Correction Pipeline") {
                VStack(alignment: .leading, spacing: 8) {
                    TextField("Raw transcript to test…", text: $sampleInput)
                        .textFieldStyle(.roundedBorder)
                    HStack {
                        Button(runningSample ? "Running…" : "Test Correction") {
                            runningSample = true
                            TranscriptCorrectionPipeline.process(rawText: sampleInput, settings: store.settings) { res in
                                sampleOutput = res.text
                                sampleSteps = res.appliedSteps
                                runningSample = false
                            }
                        }
                        .disabled(runningSample || sampleInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        if !sampleSteps.isEmpty {
                            Text("Applied: \(sampleSteps.joined(separator: " → "))")
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }
                    }
                    if !sampleOutput.isEmpty {
                        Text(sampleOutput)
                            .font(.system(size: 13))
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color(NSColor.textBackgroundColor))
                            .cornerRadius(6)
                    }
                }
                .padding(8)
            }
        }
    }
}

// MARK: - Vocabulary & Word Replacements Tab

private struct VocabularySettingsTab: View {
    @ObservedObject var store: VoiceSettingsStore
    @State private var newTerm = ""
    @State private var newPhrase = ""
    @State private var newReplacement = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Vocabulary & Word Replacements")
                .font(.title2.bold())

            GroupBox("Custom Vocabulary") {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Names, technical terms, and jargon Digby should recognize and spell accurately.")
                        .font(.caption)
                        .foregroundColor(.secondary)

                    HStack {
                        TextField("Add term (e.g. Digby, Kubernetes, GraphQL)", text: $newTerm)
                            .textFieldStyle(.roundedBorder)
                            .onSubmit { addTerm() }
                        Button("Add") { addTerm() }
                            .disabled(newTerm.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if !store.settings.vocabulary.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(store.settings.vocabulary, id: \.self) { term in
                                HStack {
                                    Text(term)
                                        .font(.system(size: 13))
                                    Spacer()
                                    Button {
                                        store.settings.vocabulary.removeAll { $0 == term }
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .foregroundColor(.secondary)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.vertical, 2)
                            }
                        }
                        .padding(.top, 4)
                    }
                }
                .padding(8)
            }

            GroupBox("Word Replacements") {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Automatically replace recurring misheard phrases after transcription.")
                        .font(.caption)
                        .foregroundColor(.secondary)

                    HStack {
                        TextField("Heard phrase (e.g. dig be)", text: $newPhrase)
                            .textFieldStyle(.roundedBorder)
                        Text("→")
                            .foregroundColor(.secondary)
                        TextField("Replacement (e.g. Digby)", text: $newReplacement)
                            .textFieldStyle(.roundedBorder)
                            .onSubmit { addReplacement() }
                        Button("Add") { addReplacement() }
                            .disabled(newPhrase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if !store.settings.replacements.isEmpty {
                        ForEach(store.settings.replacements) { item in
                            HStack {
                                Text(item.phrase)
                                    .foregroundColor(.secondary)
                                Text("→")
                                    .foregroundColor(.secondary)
                                Text(item.replacement)
                                    .fontWeight(.medium)
                                Spacer()
                                Button {
                                    store.settings.replacements.removeAll { $0.id == item.id }
                                } label: {
                                    Image(systemName: "trash")
                                        .foregroundColor(.secondary)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
                .padding(8)
            }
        }
    }

    private func addTerm() {
        let t = newTerm.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, !store.settings.vocabulary.contains(t) else { return }
        store.settings.vocabulary.append(t)
        newTerm = ""
    }

    private func addReplacement() {
        let p = newPhrase.trimmingCharacters(in: .whitespacesAndNewlines)
        let r = newReplacement.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !p.isEmpty else { return }
        store.settings.replacements.append(WordReplacement(phrase: p, replacement: r))
        newPhrase = ""
        newReplacement = ""
    }
}

// MARK: - History Tab

private struct HistorySettingsTab: View {
    @ObservedObject var store: VoiceSettingsStore
    var onInsertText: (String) -> Void
    @State private var searchQuery = ""

    private var filtered: [VoiceHistoryEntry] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return store.history }
        return store.history.filter {
            $0.finalText.localizedCaseInsensitiveContains(q) || $0.rawText.localizedCaseInsensitiveContains(q)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Dictation History (7 days)")
                    .font(.title2.bold())
                Spacer()
                if !store.history.isEmpty {
                    Button("Clear All", role: .destructive) {
                        store.clearHistory()
                    }
                }
            }

            TextField("Search dictations…", text: $searchQuery)
                .textFieldStyle(.roundedBorder)

            if filtered.isEmpty {
                Text("No dictations recorded yet.")
                    .foregroundColor(.secondary)
                    .padding(.top, 16)
            } else {
                ForEach(filtered) { item in
                    GroupBox {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(item.timestamp, style: .relative)
                                    .font(.caption)
                                    .foregroundColor(.secondary)
                                Text("· \(item.modelName) · \(item.durationMs) ms")
                                    .font(.caption)
                                    .foregroundColor(.secondary)
                                if !item.cleanupApplied.isEmpty {
                                    Text("· \(item.cleanupApplied.joined(separator: ", "))")
                                        .font(.caption)
                                        .foregroundColor(.accentColor)
                                }
                                Spacer()
                                Button("Copy") {
                                    NSPasteboard.general.clearContents()
                                    NSPasteboard.general.setString(item.finalText, forType: .string)
                                }
                                .controlSize(.small)
                                Button("Insert") {
                                    onInsertText(item.finalText)
                                }
                                .controlSize(.small)
                            }
                            Text(item.finalText)
                                .font(.system(size: 13))
                                .textSelection(.enabled)
                            if item.rawText != item.finalText {
                                Text("Raw: \(item.rawText)")
                                    .font(.caption)
                                    .foregroundColor(.secondary)
                                    .textSelection(.enabled)
                            }
                        }
                        .padding(4)
                    }
                }
            }
        }
    }
}

// MARK: - Digby Live Tab (Overlay, Speaker AEC, Kokoro TTS, Workflows, Local MCP & Practice Sandbox)

private struct DigbyLiveSettingsTab: View {
    @ObservedObject var store: VoiceSettingsStore
    @ObservedObject private var kokoro = LocalKokoroTTS.shared
    @ObservedObject private var workflowStore = CrossAppWorkflowStore.shared

    @State private var isRecordingDemo = CrossAppTeachRecorder.shared.isRecording
    @State private var workflowName = ""
    @State private var workflowStatus = ""
    @State private var mcpPort: UInt16 = LocalMCPServer.shared.boundPort
    @State private var mcpToken: String = LocalMCPServer.shared.sessionToken
    @State private var showAdvancedGrounding = false
    @State private var latestLatencyLines: [String] = LatencyTraceRecorder.shared.latest?.lines ?? []

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Digby Live")
                .font(.title2.bold())

            GroupBox("Floating Overlay & Execution Mode") {
                VStack(alignment: .leading, spacing: 10) {
                    Picker("Global Live Overlay Hotkey", selection: $store.settings.liveOverlayShortcut) {
                        ForEach(LiveOverlayShortcut.allCases) { s in
                            Text(s.label).tag(s)
                        }
                    }
                    Picker("Default Desktop Mode", selection: $store.settings.defaultLiveMode) {
                        ForEach(DefaultLiveMode.allCases) { m in
                            Text(m.label).tag(m)
                        }
                    }
                    HStack(spacing: 10) {
                        Button("Toggle Live Pill Now") {
                            if DigbyLiveHUD.shared.isVisible {
                                DigbyLiveHUD.shared.hide()
                            } else {
                                DigbyLiveHUD.shared.show(phase: .listening)
                            }
                        }
                        Button("Open Zero-TCC Practice Sandbox") {
                            PracticeSandboxWindowController.shared.show()
                        }
                    }
                    Text("Press ⌘D inside the floating pill to switch between Voice and Typing, or double-tap Escape to stop desktop control immediately.")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
                .padding(8)
            }

            GroupBox("Hands-Free Audio & Offline Ghost Voice") {
                VStack(alignment: .leading, spacing: 10) {
                    Toggle("Full-duplex speaker echo cancellation (VoiceProcessingIO for built-in MacBook speakers)", isOn: $store.settings.speakerFullDuplexAEC)
                    Text("Allows talking over Digby without headphones on built-in MacBook speakers. Automatically falls back to safe echo gating on USB mics or Bluetooth headsets.")
                        .font(.caption)
                        .foregroundColor(.secondary)

                    Divider()

                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("On-Device Kokoro Neural Voice (Ghost / Offline)")
                                .font(.subheadline.weight(.medium))
                            Text(kokoro.isModelInstalled
                                 ? (kokoro.isRuntimeAvailable ? "Installed & ready for offline spoken replies" : "Model installed — add sherpa-onnx-offline-tts to activate")
                                 : "Optional \(KokoroModelManifest.approximateSizeLabel) local neural voice for Ghost chats & airplane mode")
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }
                        Spacer()
                        if kokoro.isDownloading {
                            ProgressView()
                                .controlSize(.small)
                        } else if !kokoro.isModelInstalled {
                            Button("Download Kokoro") {
                                kokoro.downloadModel()
                            }
                        } else {
                            Button("Refresh") {
                                kokoro.refreshInstallStatus()
                            }
                            .controlSize(.small)
                        }
                    }
                    if !kokoro.statusMessage.isEmpty {
                        Text(kokoro.statusMessage)
                            .font(.caption)
                            .foregroundColor(.secondary)
                    }
                }
                .padding(8)
            }

            GroupBox("Cross-App Teach Digby (Watch Me Once)") {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        TextField("Workflow name (e.g. Morning triage)", text: $workflowName)
                            .textFieldStyle(.roundedBorder)
                        Button(isRecordingDemo ? "Stop & Save" : "Record Workflow") {
                            if isRecordingDemo {
                                let (_, compiled) = CrossAppTeachRecorder.shared.stop()
                                isRecordingDemo = false
                                if !compiled.isEmpty {
                                    let saved = workflowStore.save(name: workflowName, steps: compiled)
                                    workflowName = ""
                                    workflowStatus = "Saved '\(saved.name)' (\(saved.steps.count) steps)."
                                } else {
                                    workflowStatus = "No non-sensitive steps captured."
                                }
                            } else {
                                let ok = CrossAppTeachRecorder.shared.start()
                                isRecordingDemo = ok
                                workflowStatus = ok
                                    ? "Recording across macOS apps (passwords & sensitive apps automatically excluded)…"
                                    : "Accessibility permission required to record cross-app workflows."
                            }
                        }
                    }
                    if !workflowStatus.isEmpty {
                        Text(workflowStatus)
                            .font(.caption)
                            .foregroundColor(.secondary)
                    }
                    if workflowStore.workflows.isEmpty {
                        Text("No saved cross-app workflows yet.")
                            .font(.caption)
                            .foregroundColor(.secondary)
                    } else {
                        ForEach(workflowStore.workflows) { wf in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(wf.name)
                                        .font(.subheadline.weight(.medium))
                                    Text("\(wf.steps.count) steps\(wf.parameterNames.isEmpty ? "" : " · params: \(wf.parameterNames.joined(separator: ", "))")")
                                        .font(.caption)
                                        .foregroundColor(.secondary)
                                }
                                Spacer()
                                Button("Replay") {
                                    CrossAppWorkflowRunner.replay(
                                        workflow: wf,
                                        onProgress: { msg in workflowStatus = msg },
                                        completion: { _, msg in workflowStatus = msg }
                                    )
                                }
                                .controlSize(.small)
                                Button("Delete") {
                                    workflowStore.delete(id: wf.id)
                                }
                                .controlSize(.small)
                            }
                        }
                    }
                }
                .padding(8)
            }

            GroupBox("Local Loopback MCP Server (127.0.0.1 Only)") {
                VStack(alignment: .leading, spacing: 8) {
                    Toggle("Expose native desktop tools over loopback JSON-RPC MCP", isOn: $store.settings.localMCPEnabled)
                        .onChange(of: store.settings.localMCPEnabled) { enabled in
                            if enabled {
                                let res = LocalMCPServer.shared.start(host: "127.0.0.1", port: 0)
                                mcpPort = res.port
                                mcpToken = res.token ?? ""
                            } else {
                                LocalMCPServer.shared.stop()
                                mcpPort = 0
                                mcpToken = ""
                            }
                        }
                    if store.settings.localMCPEnabled && mcpPort > 0 {
                        HStack {
                            Text("Endpoint: http://127.0.0.1:\(mcpPort)")
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                            Spacer()
                            Button("Copy Bearer Token") {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(mcpToken, forType: .string)
                            }
                            .controlSize(.small)
                        }
                    }
                    Text("Strictly bound to 127.0.0.1 with a per-session 256-bit bearer token; mutating actions always require explicit confirmation.")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
                .padding(8)
            }

            GroupBox("Live Latency Telemetry (Zero PII)") {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(latestLatencyLines.isEmpty ? "No recent Live turns recorded yet." : "Latest turn timings")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        Spacer()
                        Button("Refresh") {
                            latestLatencyLines = LatencyTraceRecorder.shared.latest?.lines ?? []
                        }
                        .controlSize(.small)
                    }
                    ForEach(latestLatencyLines, id: \.self) { line in
                        Text(line)
                            .font(.system(.caption, design: .monospaced))
                    }
                }
                .padding(8)
            }

            DisclosureGroup("Advanced · Optional Local MLX / Stdio Grounding Worker", isExpanded: $showAdvancedGrounding) {
                VStack(alignment: .leading, spacing: 8) {
                    TextField("/usr/local/bin/digby-local-grounder --model qwen3-vl-2b", text: $store.settings.localGroundingCommand)
                        .textFieldStyle(.roundedBorder)
                    Text("Optional local stdio JSON-lines vision grounding worker run with a minimal environment and SHA-256 frame caching.")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
                .padding(.top, 6)
            }
        }
    }
}

// MARK: - Interactive Zero-TCC Practice Sandbox Window

final class PracticeSandboxWindowController {
    static let shared = PracticeSandboxWindowController()
    private var window: NSWindow?

    func show() {
        if let existing = window {
            existing.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let hosting = NSHostingController(rootView: PracticeSandboxView())
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 520, height: 360),
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        win.title = "Digby Live · Zero-TCC Practice Sandbox"
        win.contentViewController = hosting
        win.center()
        win.isReleasedWhenClosed = false
        self.window = win
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
}

private struct PracticeSandboxView: View {
    @State private var sandbox = PracticeSandbox()
    @State private var commandText = "click Star"
    @State private var lastResult = "Try: click Star · click Title · type Sprint Plan · click Save · click Color"
    @State private var traceLines: [String] = []
    @State private var tick = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Practice Digby Live commands with zero Screen Recording or Accessibility permissions.")
                .font(.caption)
                .foregroundColor(.secondary)

            // Simulated target board
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Title\(sandbox.titleFocused ? " (Focused)" : "")")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                    Text(sandbox.title)
                        .font(.headline)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(sandbox.titleFocused ? Color.accentColor.opacity(0.18) : Color(NSColor.controlBackgroundColor))
                        .cornerRadius(8)
                }
                VStack(spacing: 8) {
                    HStack(spacing: 8) {
                        badge(sandbox.starred ? "★ Star" : "☆ Star", active: sandbox.starred)
                        badge(sandbox.saved ? "✓ Save" : "Save", active: sandbox.saved)
                    }
                    badge(sandbox.blueTheme ? "Color · Blue" : "Color · Warm", active: sandbox.blueTheme)
                }
            }
            .padding(12)
            .background(sandbox.blueTheme ? Color.blue.opacity(0.08) : Color.orange.opacity(0.06))
            .cornerRadius(10)
            .id(tick)

            HStack(spacing: 8) {
                TextField("Command (e.g. click Star)", text: $commandText)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { runCommand() }
                Button("Run") { runCommand() }
                Button("Reset") {
                    sandbox.reset()
                    traceLines = []
                    lastResult = "Sandbox reset."
                    tick += 1
                }
            }

            Text(lastResult)
                .font(.callout)

            if !traceLines.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(traceLines, id: \.self) { line in
                        Text(line)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundColor(.secondary)
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(NSColor.controlBackgroundColor))
                .cornerRadius(6)
            }
            Spacer()
        }
        .padding(16)
    }

    private func badge(_ label: String, active: Bool) -> some View {
        Text(label)
            .font(.caption.weight(.medium))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(active ? Color.accentColor.opacity(0.22) : Color(NSColor.controlBackgroundColor))
            .cornerRadius(6)
    }

    private func runCommand() {
        let trace = LatencyTrace(practice: true)
        let res = sandbox.runCommand(commandText, trace: trace)
        let report = trace.finish()
        LatencyTraceRecorder.shared.record(report)
        lastResult = res.note
        traceLines = report.lines
        tick += 1
    }
}
