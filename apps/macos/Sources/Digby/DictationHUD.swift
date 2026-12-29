import Cocoa

// ── Hex-Style Non-Activating Floating Dictation HUD ──────────────────────────
// Replaces the old window-title flashing with a sleek, translucent floating
// capsule that NEVER steals focus from the composer and NEVER mutates
// window.title. Shows live microphone waveform bars, elapsed timer, active
// model label, transcribing/cleaning state, and Stop / Cancel controls.

final class DictationHUD {
    enum Mode {
        case hidden
        case recording(badge: String, elapsedSec: Int)
        case transcribing(badge: String)
        case cleaning
        case rewriting(badge: String)
        case notice(String, isError: Bool)
    }

    var onStop: (() -> Void)?
    var onCancel: (() -> Void)?

    private var panel: NSPanel!
    private let effectView = NSVisualEffectView()
    private let dotView = NSView()
    private let waveformView = WaveformBarsView()
    private let spinner = NSProgressIndicator()
    private let titleLabel = NSTextField(labelWithString: "")
    private let badgeLabel = NSTextField(labelWithString: "")
    private let stopButton = NSButton()
    private let cancelButton = NSButton()
    private var autoHideWork: DispatchWorkItem?

    init() {
        setupPanel()
    }

    private func setupPanel() {
        let frame = NSRect(x: 0, y: 0, width: 320, height: 40)
        panel = NSPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        panel.ignoresMouseEvents = false

        effectView.frame = frame
        effectView.autoresizingMask = [.width, .height]
        effectView.material = .hudWindow
        effectView.blendingMode = .behindWindow
        effectView.state = .active
        effectView.wantsLayer = true
        effectView.layer?.cornerRadius = 20
        effectView.layer?.masksToBounds = true
        effectView.layer?.borderWidth = 0.5
        effectView.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        dotView.translatesAutoresizingMaskIntoConstraints = false
        dotView.wantsLayer = true
        dotView.layer?.cornerRadius = 4
        dotView.layer?.backgroundColor = NSColor.systemRed.cgColor

        waveformView.translatesAutoresizingMaskIntoConstraints = false

        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        titleLabel.textColor = .labelColor
        titleLabel.lineBreakMode = .byTruncatingTail

        badgeLabel.translatesAutoresizingMaskIntoConstraints = false
        badgeLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        badgeLabel.textColor = .secondaryLabelColor
        badgeLabel.setContentHuggingPriority(.required, for: .horizontal)

        stopButton.translatesAutoresizingMaskIntoConstraints = false
        stopButton.bezelStyle = .rounded
        stopButton.isBordered = false
        stopButton.wantsLayer = true
        stopButton.layer?.cornerRadius = 11
        stopButton.layer?.backgroundColor = NSColor.controlAccentColor.cgColor
        stopButton.toolTip = "Finish & Insert"
        stopButton.target = self
        stopButton.action = #selector(stopPressed)
        if let img = NSImage(systemSymbolName: "checkmark", accessibilityDescription: "Done") {
            stopButton.image = img.withSymbolConfiguration(.init(pointSize: 11, weight: .bold))
        }
        stopButton.contentTintColor = .white

        cancelButton.translatesAutoresizingMaskIntoConstraints = false
        cancelButton.isBordered = false
        cancelButton.toolTip = "Cancel Dictation (Esc)"
        cancelButton.target = self
        cancelButton.action = #selector(cancelPressed)
        if let img = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Cancel") {
            cancelButton.image = img.withSymbolConfiguration(.init(pointSize: 11, weight: .semibold))
        }
        cancelButton.contentTintColor = .secondaryLabelColor

        effectView.addSubview(dotView)
        effectView.addSubview(waveformView)
        effectView.addSubview(spinner)
        effectView.addSubview(titleLabel)
        effectView.addSubview(badgeLabel)
        effectView.addSubview(stopButton)
        effectView.addSubview(cancelButton)

        NSLayoutConstraint.activate([
            dotView.leadingAnchor.constraint(equalTo: effectView.leadingAnchor, constant: 14),
            dotView.centerYAnchor.constraint(equalTo: effectView.centerYAnchor),
            dotView.widthAnchor.constraint(equalToConstant: 8),
            dotView.heightAnchor.constraint(equalToConstant: 8),

            waveformView.leadingAnchor.constraint(equalTo: dotView.trailingAnchor, constant: 8),
            waveformView.centerYAnchor.constraint(equalTo: effectView.centerYAnchor),
            waveformView.widthAnchor.constraint(equalToConstant: 36),
            waveformView.heightAnchor.constraint(equalToConstant: 18),

            spinner.leadingAnchor.constraint(equalTo: effectView.leadingAnchor, constant: 12),
            spinner.centerYAnchor.constraint(equalTo: effectView.centerYAnchor),

            titleLabel.leadingAnchor.constraint(equalTo: waveformView.trailingAnchor, constant: 8),
            titleLabel.centerYAnchor.constraint(equalTo: effectView.centerYAnchor),

            badgeLabel.leadingAnchor.constraint(greaterThanOrEqualTo: titleLabel.trailingAnchor, constant: 6),
            badgeLabel.centerYAnchor.constraint(equalTo: effectView.centerYAnchor),

            stopButton.leadingAnchor.constraint(equalTo: badgeLabel.trailingAnchor, constant: 8),
            stopButton.centerYAnchor.constraint(equalTo: effectView.centerYAnchor),
            stopButton.widthAnchor.constraint(equalToConstant: 22),
            stopButton.heightAnchor.constraint(equalToConstant: 22),

            cancelButton.leadingAnchor.constraint(equalTo: stopButton.trailingAnchor, constant: 4),
            cancelButton.trailingAnchor.constraint(equalTo: effectView.trailingAnchor, constant: -10),
            cancelButton.centerYAnchor.constraint(equalTo: effectView.centerYAnchor),
            cancelButton.widthAnchor.constraint(equalToConstant: 22),
            cancelButton.heightAnchor.constraint(equalToConstant: 22),
        ])

        panel.contentView = effectView
    }

    func update(mode: Mode, position: IndicatorPosition, anchorWindow: NSWindow?) {
        autoHideWork?.cancel()
        autoHideWork = nil

        if position == .hidden {
            panel.orderOut(nil)
            return
        }

        switch mode {
        case .hidden:
            spinner.stopAnimation(nil)
            panel.orderOut(nil)
            return

        case .recording(let badge, let elapsedSec):
            dotView.isHidden = false
            dotView.layer?.backgroundColor = NSColor.systemRed.cgColor
            waveformView.isHidden = false
            spinner.stopAnimation(nil)
            spinner.isHidden = true
            let mins = elapsedSec / 60
            let secs = elapsedSec % 60
            titleLabel.stringValue = String(format: "Listening %d:%02d", mins, secs)
            badgeLabel.stringValue = badge
            stopButton.isHidden = false
            cancelButton.isHidden = false
            show(position: position, anchorWindow: anchorWindow)

        case .transcribing(let badge):
            dotView.isHidden = true
            waveformView.isHidden = true
            spinner.isHidden = false
            spinner.startAnimation(nil)
            titleLabel.stringValue = "Transcribing…"
            badgeLabel.stringValue = badge
            stopButton.isHidden = true
            cancelButton.isHidden = true
            show(position: position, anchorWindow: anchorWindow)

        case .cleaning:
            dotView.isHidden = true
            waveformView.isHidden = true
            spinner.isHidden = false
            spinner.startAnimation(nil)
            titleLabel.stringValue = "Cleaning up…"
            badgeLabel.stringValue = "Digby"
            stopButton.isHidden = true
            cancelButton.isHidden = true
            show(position: position, anchorWindow: anchorWindow)

        case .rewriting(let badge):
            dotView.isHidden = true
            waveformView.isHidden = true
            spinner.isHidden = false
            spinner.startAnimation(nil)
            titleLabel.stringValue = "Rewriting…"
            badgeLabel.stringValue = badge
            stopButton.isHidden = true
            cancelButton.isHidden = true
            show(position: position, anchorWindow: anchorWindow)

        case .notice(let msg, let isError):
            dotView.isHidden = false
            dotView.layer?.backgroundColor = (isError ? NSColor.systemOrange : NSColor.systemGreen).cgColor
            waveformView.isHidden = true
            spinner.stopAnimation(nil)
            spinner.isHidden = true
            titleLabel.stringValue = msg
            badgeLabel.stringValue = ""
            stopButton.isHidden = true
            cancelButton.isHidden = true
            show(position: position, anchorWindow: anchorWindow)

            let work = DispatchWorkItem { [weak self] in
                self?.panel.orderOut(nil)
            }
            autoHideWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.8, execute: work)
        }
    }

    func pushLevel(_ rms: Float) {
        waveformView.push(level: rms)
    }

    private func show(position: IndicatorPosition, anchorWindow: NSWindow?) {
        // Place the HUD on the screen containing the active mouse/app when dictating globally
        // (falling back to anchorWindow's screen if Digby itself is frontmost).
        let mouseScreen = NSScreen.screens.first(where: { NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) })
        let screen = (NSApp.isActive ? anchorWindow?.screen : mouseScreen)
            ?? NSScreen.main
            ?? NSScreen.screens.first
        guard let visible = screen?.visibleFrame else { return }
        let width: CGFloat = 360
        let height: CGFloat = 40
        let x = visible.midX - width / 2
        let y: CGFloat = (position == .bottom)
            ? visible.minY + 24
            : visible.maxY - height - 16
        panel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
        panel.orderFrontRegardless()
    }

    @objc private func stopPressed() { onStop?() }
    @objc private func cancelPressed() { onCancel?() }
}

private final class WaveformBarsView: NSView {
    private var bars: [CGFloat] = Array(repeating: 0.15, count: 7)

    func push(level: Float) {
        // Normalize RMS into [0.15, 1.0]
        let norm = CGFloat(min(1.0, max(0.15, Double(level) * 6.5)))
        bars.removeFirst()
        bars.append(norm)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let count = bars.count
        let barW: CGFloat = 3
        let gap: CGFloat = 2.5
        let totalW = CGFloat(count) * barW + CGFloat(count - 1) * gap
        let startX = (bounds.width - totalW) / 2
        NSColor.systemRed.withAlphaComponent(0.9).setFill()
        for (i, v) in bars.enumerated() {
            let h = max(3, bounds.height * v)
            let x = startX + CGFloat(i) * (barW + gap)
            let y = (bounds.height - h) / 2
            let path = NSBezierPath(roundedRect: NSRect(x: x, y: y, width: barW, height: h), xRadius: 1.5, yRadius: 1.5)
            path.fill()
        }
    }
}
