import Cocoa
import QuartzCore

// ── Digby Live Unified Floating HUD (Orb + Pill + Reply Capsules) ────────────
// Minimalist floating Digby Computer Use interface anchored top-center just under
// the macOS menu bar (draggable to top-left / top-center / top-right):
//   - `sharingType = .none` so screenshots NEVER capture Digby's own HUD chrome.
//   - WindowServer-only Core Animation breathing (`CABasicAnimation`) for 0%
//     idle CPU (stops animation whenever idle or Reduce Motion is enabled).
//   - Single-line vibrancy status pill showing "Listening", "Working", or a
//     persistent 2–4 word task title, plus round Stop button and inline text
//     entry (`⌘D` toggles Voice ↔ Typing; `yieldFocus()` cleanly returns
//     keyboard focus to underlying apps via orderOut + orderFrontRegardless).
//   - Stacked dark on-screen Reply Capsules beneath the pill (last 3 replies,
//     streaming dot while more is coming, restylable font size & color).
//   - `avoid(rect:)` self-dodge automatically slides the HUD away if a planned
//     click or annotation overlaps its frame.

/// Non-activating panel subclass that intercepts `⌘D` (Voice ↔ Typing) and
/// `Esc` cleanly even while the pill's text field holds first-responder focus.
private final class LiveHUDPanel: NSPanel {
    var onCmdD: (() -> Void)?
    var onEsc: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if mods == .command, event.charactersIgnoringModifiers?.lowercased() == "d" {
            onCmdD?()
            return true
        }
        if event.keyCode == 53 {
            onEsc?()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

final class DigbyLiveHUD: NSObject, NSTextFieldDelegate {
    static let shared = DigbyLiveHUD()

    enum Phase: Equatable {
        case hidden
        case idle
        case listening
        case working(title: String)
        case paused(reason: String)
    }

    enum HorizontalAnchor: String {
        case left
        case center
        case right
    }

    struct ReplyCapsule {
        let id: String
        var text: String
        var streaming: Bool
        var textColor: NSColor
        var fontSize: CGFloat
    }

    enum LiveMode: String, CaseIterable {
        case drive
        case background
        case guide

        var badgeTitle: String {
            switch self {
            case .drive: return "Drive"
            case .background: return "Bg"
            case .guide: return "Guide"
            }
        }

        var badgeColor: NSColor {
            switch self {
            case .drive: return NSColor(calibratedRed: 0.14, green: 0.68, blue: 0.94, alpha: 0.92)
            case .background: return NSColor(calibratedRed: 0.44, green: 0.36, blue: 0.92, alpha: 0.92)
            case .guide: return NSColor(calibratedRed: 0.14, green: 0.72, blue: 0.50, alpha: 0.92)
            }
        }

        var next: LiveMode {
            switch self {
            case .drive: return .background
            case .background: return .guide
            case .guide: return .drive
            }
        }
    }

    var onStop: (() -> Void)?
    var onClose: (() -> Void)?
    var onSubmitText: ((String) -> Void)?
    var onToggleMic: (() -> Void)?
    var onModeChanged: ((LiveMode) -> Void)?
    var onToggleSpeakReplies: ((Bool) -> Void)?

    private var panel: LiveHUDPanel?
    private var rootView = NSView()
    private var orbView = NSView()
    private var pillContainer = NSView()
    private var pillEffect = NSVisualEffectView()
    private var modeButton = NSButton()
    private var statusLabel = NSTextField(labelWithString: "Listening")
    private var inputField = NSTextField()
    private var micButton = NSButton()
    private var speakButton = NSButton()
    private var stopButton = NSButton()
    private var capsuleStack = NSStackView()
    private var localKeyMonitor: Any?
    private var moveObserver: NSObjectProtocol?

    private(set) var phase: Phase = .hidden
    private(set) var typingMode = false
    private(set) var liveMode: LiveMode = .drive
    private(set) var micListening = false
    private(set) var speakRepliesEnabled = true
    private var isSpeaking = false
    private var interimTranscript: String = ""
    private var currentReplyFontSize: CGFloat = 14.0
    private var anchor: HorizontalAnchor = .center
    private var userDraggedOrigin: NSPoint? = nil
    private var isRepositioningProgrammatically = false
    private var replies: [ReplyCapsule] = []
    private var fadeWork: DispatchWorkItem?
    private var currentLevel: CGFloat = 0

    static let panelWidth: CGFloat = 396.0
    static let pillWidth: CGFloat = 364.0
    static let capsuleMaxTextWidth: CGFloat = 336.0

    private override init() {
        super.init()
        if let raw = UserDefaults.standard.string(forKey: "digbyLiveHUDAnchor"),
           let saved = HorizontalAnchor(rawValue: raw) {
            anchor = saved
        }
    }

    var isVisible: Bool {
        return panel?.isVisible == true && phase != .hidden
    }

    var currentFrame: CGRect {
        return panel?.frame ?? .zero
    }

    // MARK: - Public API

    func show(phase: Phase, typing: Bool? = nil) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.phase = phase
            if let t = typing { self.typingMode = t }
            if phase == .hidden {
                self.hide()
                return
            }
            self.ensurePanel()
            self.applyVisualState()
            self.repositionPanel()
            self.panel?.orderFrontRegardless()
            self.installKeyMonitorIfNeeded()
            if self.typingMode {
                self.panel?.makeKey()
                self.panel?.makeFirstResponder(self.inputField)
            }
        }
    }

    func hide() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.phase = .hidden
            self.typingMode = false
            self.micListening = false
            self.isSpeaking = false
            self.interimTranscript = ""
            self.replies.removeAll()
            self.fadeWork?.cancel()
            self.fadeWork = nil
            self.removeKeyMonitor()
            self.orbView.layer?.removeAnimation(forKey: "digbyBreath")
            self.panel?.orderOut(nil)
        }
    }

    func setLiveMode(_ mode: LiveMode) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.liveMode = mode
            self.applyVisualState()
        }
    }

    func setMicListening(_ active: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.micListening = active
            self.applyVisualState()
        }
    }

    func setSpeakRepliesEnabled(_ enabled: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.speakRepliesEnabled = enabled
            self.applyVisualState()
        }
    }

    /// Keep reply capsules visible while TTS is actively speaking; start the
    /// 14 s post-speech read fade timer once playback completes.
    func setSpeaking(_ speaking: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.isSpeaking = speaking
            if speaking {
                self.fadeWork?.cancel()
                self.fadeWork = nil
            } else if !self.replies.isEmpty && !self.replies.contains(where: { $0.streaming }) {
                self.scheduleCapsuleFade(afterSeconds: 14.0)
            }
            self.applyVisualState()
        }
    }

    func clearReplies() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.fadeWork?.cancel()
            self.fadeWork = nil
            guard !self.replies.isEmpty else { return }
            self.replies.removeAll()
            self.rebuildCapsules()
            self.repositionPanel()
        }
    }

    /// Pure dynamic capsule height calculator (unit-tested in DigbyPhase7Tests)
    /// so multi-line and restyled-font replies NEVER clip inside fixed 44pt rows.
    static func measureCapsuleHeight(text: String, fontSize: CGFloat, maxTextWidth: CGFloat = panelWidth - 60.0) -> CGFloat {
        let clampedFont = max(11.0, min(36.0, fontSize))
        let font = NSFont.systemFont(ofSize: clampedFont, weight: .regular)
        let boundedW = max(120.0, maxTextWidth)
        let rect = (text as NSString).boundingRect(
            with: NSSize(width: boundedW, height: 220.0),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: font]
        )
        let verticalPadding: CGFloat = 18.0
        let lineH = ceil(font.ascender - font.descender + font.leading)
        let maxHeight = ceil(lineH * 5.0) + verticalPadding
        return max(36.0, min(maxHeight, ceil(rect.height) + verticalPadding))
    }

    static func measureCapsulesStackHeight(_ capsules: [ReplyCapsule], maxTextWidth: CGFloat = capsuleMaxTextWidth) -> CGFloat {
        guard !capsules.isEmpty else { return 0 }
        let spacing: CGFloat = 6.0
        var total: CGFloat = 8.0
        for (idx, cap) in capsules.enumerated() {
            let suffix = cap.streaming ? " ●" : ""
            total += measureCapsuleHeight(text: cap.text + suffix, fontSize: cap.fontSize, maxTextWidth: maxTextWidth)
            if idx + 1 < capsules.count { total += spacing }
        }
        return total
    }

    /// Update live volatile interim speech captions shown directly inside the
    /// status pill while listening (fed by macOS 26 SpeechAnalyzer or speculative STT).
    func setInterimTranscript(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.isVisible else { return }
            self.interimTranscript = trimmed
            self.applyVisualState()
        }
    }

    private func installKeyMonitorIfNeeded() {
        guard localKeyMonitor == nil else { return }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self = self, self.isVisible else { return event }
            let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if mods == .command, event.charactersIgnoringModifiers?.lowercased() == "d" {
                self.toggleTypingMode()
                return nil
            }
            return event
        }
    }

    private func removeKeyMonitor() {
        if let m = localKeyMonitor {
            NSEvent.removeMonitor(m)
            localKeyMonitor = nil
        }
    }

    /// Toggle Voice ↔ Typing (`⌘D` inside the Live pill).
    func toggleTypingMode() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.typingMode.toggle()
            if self.phase == .hidden {
                self.phase = .idle
            }
            self.show(phase: self.phase, typing: self.typingMode)
        }
    }

    /// Relinquish keyboard focus from the non-activating NSPanel back to the active
    /// target application before dispatching synthetic clicks or keystrokes.
    func yieldFocus() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let p = self.panel, p.isVisible else { return }
            self.typingMode = false
            self.applyVisualState()
            p.orderOut(nil)
            p.orderFrontRegardless()
        }
    }

    /// Push isolated live mic RMS level (throttled externally to ~20 Hz) to brighten the orb.
    func pushAudioLevel(_ rms: Float) {
        let clamped = CGFloat(max(0.0, min(1.0, rms * 5.0)))
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.isVisible else { return }
            self.currentLevel = clamped
            let alpha = 0.65 + 0.35 * clamped
            self.orbView.alphaValue = alpha
        }
    }

    /// Show or update an on-screen dark reply capsule beneath the pill (keeps last 3).
    func pushReplyCapsule(
        id: String = UUID().uuidString,
        text: String,
        streaming: Bool = false,
        textColor: NSColor = .white,
        fontSize: CGFloat? = nil
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            let effectiveFont = fontSize ?? self.currentReplyFontSize
            self.fadeWork?.cancel()
            if self.phase == .hidden {
                self.phase = .idle
                self.ensurePanel()
                self.applyVisualState()
                self.panel?.orderFrontRegardless()
            }
            if let idx = self.replies.firstIndex(where: { $0.id == id }) {
                self.replies[idx].text = trimmed
                self.replies[idx].streaming = streaming
                self.replies[idx].textColor = textColor
                self.replies[idx].fontSize = effectiveFont
            } else {
                self.replies.append(ReplyCapsule(id: id, text: trimmed, streaming: streaming, textColor: textColor, fontSize: effectiveFont))
                if self.replies.count > 3 {
                    self.replies.removeFirst(self.replies.count - 3)
                }
            }
            self.rebuildCapsules()
            self.repositionPanel()

            if !streaming && !self.isSpeaking {
                self.scheduleCapsuleFade(afterSeconds: 14.0)
            }
        }
    }

    private func scheduleCapsuleFade(afterSeconds delay: TimeInterval) {
        fadeWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, !self.isSpeaking else { return }
            self.replies.removeAll()
            self.rebuildCapsules()
            self.repositionPanel()
        }
        fadeWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    /// Restyle the latest reply capsule on request (e.g., "write that in red and bigger").
    func restyleLatestReply(color: NSColor? = nil, fontSize: CGFloat? = nil, fontSizeDelta: CGFloat = 0) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if let fs = fontSize {
                self.currentReplyFontSize = max(11.0, min(36.0, fs))
            } else if fontSizeDelta != 0 {
                self.currentReplyFontSize = max(11.0, min(36.0, self.currentReplyFontSize + fontSizeDelta))
            }
            guard !self.replies.isEmpty else { return }
            let last = self.replies.count - 1
            if let c = color { self.replies[last].textColor = c }
            self.replies[last].fontSize = self.currentReplyFontSize
            self.rebuildCapsules()
            self.repositionPanel()
        }
    }

    /// Self-dodge: if an upcoming Quartz click/annotation rect overlaps the pill,
    /// slide horizontally to an unobstructed top corner automatically.
    func avoid(quartzRect: CGRect) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let p = self.panel, p.isVisible,
                  let screen = p.screen ?? NSScreen.main else { return }
            // Convert panel's AppKit bottom-left frame to Quartz top-left frame.
            let panelQuartz = CGRect(
                x: p.frame.minX,
                y: screen.frame.maxY - p.frame.maxY,
                width: p.frame.width,
                height: p.frame.height
            )
            guard panelQuartz.intersects(quartzRect.insetBy(dx: -14, dy: -14)) else { return }
            self.userDraggedOrigin = nil
            self.anchor = (self.anchor == .center || self.anchor == .left) ? .right : .left
            self.repositionPanel(animated: true)
        }
    }

    // MARK: - Panel Construction

    private func ensurePanel() {
        guard panel == nil else { return }

        let p = LiveHUDPanel(
            contentRect: NSRect(x: 0, y: 0, width: Self.panelWidth, height: 78),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.onCmdD = { [weak self] in self?.toggleTypingMode() }
        p.onEsc = { [weak self] in
            guard let self = self else { return }
            if self.typingMode {
                self.inputField.stringValue = ""
                self.yieldFocus()
            } else if !self.replies.isEmpty {
                self.clearReplies()
            } else {
                self.onClose?()
                self.hide()
            }
        }
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.level = .statusBar
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        p.hidesOnDeactivate = false
        p.sharingType = .none // Invisible to ScreenCaptureKit / screenshots!
        p.isMovableByWindowBackground = true

        rootView = NSView(frame: NSRect(x: 0, y: 0, width: Self.panelWidth, height: 78))
        rootView.wantsLayer = true

        // Orb overlapping top edge of pill
        orbView = NSView(frame: NSRect(x: (Self.panelWidth - 36) / 2, y: 40, width: 36, height: 36))
        orbView.wantsLayer = true
        orbView.layer?.cornerRadius = 18
        orbView.layer?.backgroundColor = NSColor(calibratedRed: 0.18, green: 0.72, blue: 0.96, alpha: 0.95).cgColor
        orbView.layer?.borderWidth = 1.5
        orbView.layer?.borderColor = NSColor.white.withAlphaComponent(0.75).cgColor

        // Pill surface: macOS 26 Liquid Glass (`NSGlassEffectView`) when compiled
        // on macOS 26 SDK and Reduce Transparency is OFF; AppKit vibrancy fallback
        // on macOS 12–15 and accessibility Reduce Transparency mode.
        let reduceTransparency = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        pillContainer = Self.makePillSurfaceView(
            frame: NSRect(x: (Self.panelWidth - Self.pillWidth) / 2, y: 6, width: Self.pillWidth, height: 36),
            reduceTransparency: reduceTransparency,
            fallbackEffect: &pillEffect
        )

        micButton = NSButton(frame: NSRect(x: 8, y: 6, width: 24, height: 24))
        micButton.isBordered = false
        micButton.toolTip = "Toggle Live Hands-Free Mic"
        micButton.target = self
        micButton.action = #selector(micPressed)
        if let img = NSImage(systemSymbolName: "mic.fill", accessibilityDescription: "Voice") {
            micButton.image = img.withSymbolConfiguration(.init(pointSize: 12, weight: .semibold))
        }

        modeButton = NSButton(frame: NSRect(x: 34, y: 7, width: 46, height: 22))
        modeButton.isBordered = false
        modeButton.wantsLayer = true
        modeButton.layer?.cornerRadius = 10
        modeButton.font = .systemFont(ofSize: 10.5, weight: .semibold)
        modeButton.toolTip = "Click to switch mode: Drive / Background / Guide"
        modeButton.target = self
        modeButton.action = #selector(modePressed)

        statusLabel = NSTextField(labelWithString: "Listening")
        statusLabel.frame = NSRect(x: 86, y: 9, width: 214, height: 18)
        statusLabel.font = .systemFont(ofSize: 12.5, weight: .medium)
        statusLabel.textColor = .labelColor
        statusLabel.alignment = .center
        statusLabel.lineBreakMode = .byTruncatingTail

        inputField = NSTextField(frame: NSRect(x: 86, y: 7, width: 214, height: 22))
        inputField.placeholderString = "Tell Digby what to do…"
        inputField.isBordered = false
        inputField.drawsBackground = false
        inputField.focusRingType = .none
        inputField.font = .systemFont(ofSize: 12.5, weight: .regular)
        inputField.delegate = self
        inputField.isHidden = true

        speakButton = NSButton(frame: NSRect(x: 304, y: 6, width: 24, height: 24))
        speakButton.isBordered = false
        speakButton.toolTip = "Toggle Spoken Replies"
        speakButton.target = self
        speakButton.action = #selector(speakTogglePressed)
        if let img = NSImage(systemSymbolName: "speaker.wave.2.fill", accessibilityDescription: "Speak replies") {
            speakButton.image = img.withSymbolConfiguration(.init(pointSize: 11, weight: .medium))
        }

        stopButton = NSButton(frame: NSRect(x: 332, y: 6, width: 24, height: 24))
        stopButton.isBordered = false
        stopButton.wantsLayer = true
        stopButton.layer?.cornerRadius = 12
        stopButton.layer?.backgroundColor = NSColor.labelColor.cgColor
        stopButton.toolTip = "Stop / Close Digby Live"
        stopButton.target = self
        stopButton.action = #selector(stopPressed)
        if let img = NSImage(systemSymbolName: "stop.fill", accessibilityDescription: "Stop") {
            stopButton.image = img.withSymbolConfiguration(.init(pointSize: 9, weight: .bold))
        }
        stopButton.contentTintColor = .windowBackgroundColor

        pillContainer.addSubview(micButton)
        pillContainer.addSubview(modeButton)
        pillContainer.addSubview(statusLabel)
        pillContainer.addSubview(inputField)
        pillContainer.addSubview(speakButton)
        pillContainer.addSubview(stopButton)

        capsuleStack = NSStackView()
        capsuleStack.orientation = .vertical
        capsuleStack.alignment = .centerX
        capsuleStack.spacing = 6

        rootView.addSubview(pillContainer)
        rootView.addSubview(orbView)
        rootView.addSubview(capsuleStack)

        p.contentView = rootView
        panel = p

        moveObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didMoveNotification,
            object: p,
            queue: .main
        ) { [weak self] _ in
            guard let self = self, !self.isRepositioningProgrammatically, let frame = self.panel?.frame else { return }
            self.userDraggedOrigin = frame.origin
        }
    }

    private static func makePillSurfaceView(
        frame: NSRect,
        reduceTransparency: Bool,
        fallbackEffect: inout NSVisualEffectView
    ) -> NSView {
        #if canImport(FoundationModels)
        if #available(macOS 26.0, *), !reduceTransparency {
            let glass = NSGlassEffectView(frame: frame)
            glass.cornerRadius = 17
            glass.wantsLayer = true
            glass.layer?.cornerRadius = 17
            glass.layer?.masksToBounds = true
            return glass
        }
        #endif
        let effect = NSVisualEffectView(frame: frame)
        effect.material = reduceTransparency ? .windowBackground : .hudWindow
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 17
        effect.layer?.masksToBounds = true
        effect.layer?.borderWidth = 0.5
        effect.layer?.borderColor = NSColor.white.withAlphaComponent(0.22).cgColor
        fallbackEffect = effect
        return effect
    }

    private func applyVisualState() {
        guard panel != nil else { return }
        statusLabel.isHidden = typingMode
        inputField.isHidden = !typingMode

        // Update mode badge styling
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 10.5, weight: .semibold),
            .foregroundColor: NSColor.white,
        ]
        modeButton.attributedTitle = NSAttributedString(string: liveMode.badgeTitle, attributes: attrs)
        modeButton.layer?.backgroundColor = liveMode.badgeColor.cgColor

        // Update mic button visual state
        let micSymbol = micListening ? "mic.fill" : "mic.slash.fill"
        if let img = NSImage(systemSymbolName: micSymbol, accessibilityDescription: "Voice") {
            micButton.image = img.withSymbolConfiguration(.init(pointSize: 12, weight: .semibold))
        }
        micButton.contentTintColor = micListening ? .systemCyan : .secondaryLabelColor

        // Update speak toggle button state
        let spkSymbol = speakRepliesEnabled ? "speaker.wave.2.fill" : "speaker.slash.fill"
        if let img = NSImage(systemSymbolName: spkSymbol, accessibilityDescription: "Speak replies") {
            speakButton.image = img.withSymbolConfiguration(.init(pointSize: 11, weight: .medium))
        }
        speakButton.contentTintColor = speakRepliesEnabled ? .labelColor : .tertiaryLabelColor

        let isWorkingPhase: Bool
        let shouldBreathe: Bool
        switch phase {
        case .hidden, .idle:
            statusLabel.stringValue = "Digby Live · ⌘D"
            orbView.alphaValue = 0.62
            orbView.layer?.backgroundColor = NSColor(calibratedRed: 0.18, green: 0.72, blue: 0.96, alpha: 0.95).cgColor
            shouldBreathe = false
            isWorkingPhase = false
        case .listening:
            statusLabel.stringValue = interimTranscript.isEmpty ? "Listening · ⌘D to type" : interimTranscript
            orbView.alphaValue = 0.95
            orbView.layer?.backgroundColor = NSColor(calibratedRed: 0.16, green: 0.78, blue: 0.98, alpha: 0.98).cgColor
            shouldBreathe = false
            isWorkingPhase = false
        case .working(let title):
            statusLabel.stringValue = title.isEmpty ? "Working" : title
            orbView.alphaValue = 1.0
            orbView.layer?.backgroundColor = liveMode.badgeColor.cgColor
            shouldBreathe = true
            isWorkingPhase = true
        case .paused(let reason):
            statusLabel.stringValue = reason
            orbView.alphaValue = 0.75
            orbView.layer?.backgroundColor = NSColor.systemOrange.withAlphaComponent(0.90).cgColor
            shouldBreathe = false
            isWorkingPhase = false
        }

        // Stop icon while working or speaking; Close (×) icon while idle/listening
        let stopSym = (isWorkingPhase || isSpeaking) ? "stop.fill" : "xmark"
        if let img = NSImage(systemSymbolName: stopSym, accessibilityDescription: (isWorkingPhase || isSpeaking) ? "Stop" : "Close") {
            stopButton.image = img.withSymbolConfiguration(.init(pointSize: 9, weight: .bold))
        }
        stopButton.layer?.backgroundColor = (isWorkingPhase || isSpeaking)
            ? NSColor.systemRed.withAlphaComponent(0.92).cgColor
            : NSColor.labelColor.withAlphaComponent(0.82).cgColor

        // WindowServer-only CABasicAnimation = 0% idle CPU!
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if shouldBreathe && !reduceMotion {
            if orbView.layer?.animation(forKey: "digbyBreath") == nil {
                let anim = CABasicAnimation(keyPath: "transform.scale")
                anim.fromValue = 0.94
                anim.toValue = 1.08
                anim.duration = 0.95
                anim.autoreverses = true
                anim.repeatCount = .infinity
                anim.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                orbView.layer?.add(anim, forKey: "digbyBreath")
            }
        } else {
            orbView.layer?.removeAnimation(forKey: "digbyBreath")
        }
    }

    private func rebuildCapsules() {
        for v in capsuleStack.arrangedSubviews {
            capsuleStack.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        for cap in replies {
            let suffix = cap.streaming ? " ●" : ""
            let lbl = NSTextField(wrappingLabelWithString: cap.text + suffix)
            lbl.font = .systemFont(ofSize: cap.fontSize, weight: .regular)
            lbl.textColor = cap.textColor
            lbl.maximumNumberOfLines = 5
            lbl.preferredMaxLayoutWidth = Self.capsuleMaxTextWidth

            let box = NSView()
            box.wantsLayer = true
            box.layer?.cornerRadius = 14
            box.layer?.backgroundColor = NSColor(calibratedWhite: 0.07, alpha: 0.93).cgColor
            box.layer?.borderWidth = 0.5
            box.layer?.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor
            box.translatesAutoresizingMaskIntoConstraints = false
            lbl.translatesAutoresizingMaskIntoConstraints = false
            box.addSubview(lbl)
            NSLayoutConstraint.activate([
                lbl.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 14),
                lbl.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -14),
                lbl.topAnchor.constraint(equalTo: box.topAnchor, constant: 8),
                lbl.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -8),
                box.widthAnchor.constraint(lessThanOrEqualToConstant: Self.panelWidth - 16),
            ])
            capsuleStack.addArrangedSubview(box)
        }
    }

    private func repositionPanel(animated: Bool = false) {
        guard let p = panel, let screen = p.screen ?? NSScreen.main ?? NSScreen.screens.first else { return }
        let capsHeight = Self.measureCapsulesStackHeight(replies)
        let headerH: CGFloat = 78.0
        let totalH: CGFloat = headerH + capsHeight
        let totalW: CGFloat = Self.panelWidth

        rootView.frame = NSRect(x: 0, y: 0, width: totalW, height: totalH)
        orbView.frame = NSRect(x: (totalW - 36) / 2, y: totalH - 38, width: 36, height: 36)
        pillContainer.frame = NSRect(x: (totalW - Self.pillWidth) / 2, y: totalH - 70, width: Self.pillWidth, height: 36)
        capsuleStack.frame = NSRect(x: 8, y: 4, width: totalW - 16, height: max(0, capsHeight - 4))

        let vf = screen.visibleFrame
        let targetFrame: NSRect
        if let dragged = userDraggedOrigin {
            // Preserve the user's custom drag top-edge so capsules expand cleanly downward!
            let oldTopY = p.frame.maxY > 0 ? p.frame.maxY : (dragged.y + totalH)
            let clampedX = max(vf.minX + 8, min(vf.maxX - totalW - 8, dragged.x))
            let clampedY = max(vf.minY + 8, min(vf.maxY - totalH - 4, oldTopY - totalH))
            targetFrame = NSRect(x: clampedX, y: clampedY, width: totalW, height: totalH)
        } else {
            let topY = min(vf.maxY, screen.frame.maxY - 28) - totalH - 6
            let x: CGFloat
            switch anchor {
            case .left:
                x = vf.minX + 16
            case .center:
                x = vf.midX - totalW / 2
            case .right:
                x = vf.maxX - totalW - 16
            }
            targetFrame = NSRect(x: x, y: topY, width: totalW, height: totalH)
        }

        isRepositioningProgrammatically = true
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if animated && !reduceMotion {
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.18
                p.animator().setFrame(targetFrame, display: true)
            }, completionHandler: { [weak self] in
                self?.isRepositioningProgrammatically = false
            })
        } else {
            p.setFrame(targetFrame, display: true)
            isRepositioningProgrammatically = false
        }
    }

    // MARK: - Actions & TextField Delegate

    @objc private func stopPressed() {
        let isWorking: Bool
        if case .working = phase { isWorking = true } else { isWorking = false }
        if isWorking || isSpeaking {
            DesktopActuator.shared.cancelCurrentWork()
            onStop?()
            show(phase: micListening ? .listening : .idle)
        } else {
            onClose?()
            hide()
        }
    }

    @objc private func micPressed() {
        typingMode = false
        onToggleMic?()
    }

    @objc private func modePressed() {
        liveMode = liveMode.next
        applyVisualState()
        onModeChanged?(liveMode)
    }

    @objc private func speakTogglePressed() {
        speakRepliesEnabled.toggle()
        applyVisualState()
        onToggleSpeakReplies?(speakRepliesEnabled)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            let text = inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            inputField.stringValue = ""
            yieldFocus()
            if !text.isEmpty {
                onSubmitText?(text)
            }
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            inputField.stringValue = ""
            yieldFocus()
            return true
        }
        return false
    }
}
