import ApplicationServices
import Carbon
import Cocoa
import SwiftUI

// ── Floating Draggable-Tile macOS TCC Permission Helper ──────────────────────
// Opens the exact System Settings Privacy pane and docks a lightweight,
// non-activating floating helper panel directly beneath it containing a real
// draggable `Digby.app` file tile (`NSItemProvider(object: Bundle.main.bundleURL)`),
// 1 Hz live grant polling, Screen Recording relaunch button, and one-click
// `tccutil reset All` recovery for stale re-signed TCC entries.
//
// Also supplies the Apple Event check used by `applicationShouldTerminate` so
// when macOS System Settings quits `Digby.app` after toggling Screen Recording,
// Digby automatically pops straight back open (while honoring normal ⌘Q quits).

extension Notification.Name {
    static let digbyPermissionGranted = Notification.Name("digbyPermissionGranted")
}

final class PermissionHelper {
    enum Kind: String {
        case accessibility = "Accessibility"
        case screenRecording = "Screen Recording"

        var settingsPane: String {
            switch self {
            case .accessibility: return "Privacy_Accessibility"
            case .screenRecording: return "Privacy_ScreenCapture"
            }
        }
    }

    static let shared = PermissionHelper()

    private var panel: NSPanel?
    private var pollTimer: Timer?
    private var activeKind: Kind?

    private init() {}

    static func isGranted(_ kind: Kind) -> Bool {
        switch kind {
        case .accessibility:
            return AXIsProcessTrusted()
        case .screenRecording:
            return CGPreflightScreenCaptureAccess()
        }
    }

    /// Ask macOS to register Digby in the requested privacy pane, open System
    /// Settings directly to that pane, and float the draggable-tile helper under it.
    func request(_ kind: Kind) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            switch kind {
            case .accessibility:
                let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
                _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
            case .screenRecording:
                _ = CGRequestScreenCaptureAccess()
            }
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(kind.settingsPane)") {
                NSWorkspace.shared.open(url)
            }
            self.show(kind)
        }
    }

    func show(_ kind: Kind) {
        close()
        activeKind = kind

        let panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 356, height: 186),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isMovableByWindowBackground = true
        panel.sharingType = .none

        let host = NSHostingView(rootView: DigbyPermissionHelperView(
            kind: kind,
            initiallyGranted: Self.isGranted(kind),
            onClose: { [weak self] in self?.close() }
        ))
        panel.contentView = host
        let fitting = host.fittingSize
        panel.setContentSize(NSSize(width: max(356, fitting.width), height: max(168, fitting.height)))

        self.panel = panel
        positionBeneathSettings(panel)
        panel.orderFrontRegardless()

        // 1 Hz poll only while the helper panel is visible (0% CPU when closed).
        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            guard let self = self, let p = self.panel else { return }
            self.positionBeneathSettings(p)
            if Self.isGranted(kind) {
                NotificationCenter.default.post(name: .digbyPermissionGranted, object: kind.rawValue)
            }
        }
    }

    func close() {
        pollTimer?.invalidate()
        pollTimer = nil
        panel?.orderOut(nil)
        panel = nil
        activeKind = nil
    }

    /// Dock beneath the System Settings / System Preferences window if visible;
    /// otherwise anchor near bottom-center of the main display.
    private func positionBeneathSettings(_ panel: NSPanel) {
        guard let screen = NSScreen.screens.first else { return }
        let size = panel.frame.size
        var origin = NSPoint(
            x: screen.frame.midX - size.width / 2,
            y: screen.visibleFrame.minY + 72
        )

        let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        if let settingsWin = infoList.first(where: { win in
            let owner = (win[kCGWindowOwnerName as String] as? String) ?? ""
            let layer = (win[kCGWindowLayer as String] as? Int) ?? -1
            return layer == 0 && (owner == "System Settings" || owner == "System Preferences")
        }),
           let boundsDict = settingsWin[kCGWindowBounds as String] as? NSDictionary,
           let cgRect = CGRect(dictionaryRepresentation: boundsDict) {
            // Convert Quartz top-left coordinates to AppKit bottom-left coordinates.
            let bottomY = screen.frame.maxY - cgRect.maxY
            let targetX = max(
                screen.visibleFrame.minX + 12,
                min(screen.visibleFrame.maxX - size.width - 12, cgRect.midX - size.width / 2)
            )
            let targetY = max(screen.visibleFrame.minY + 12, bottomY - size.height - 12)
            origin = NSPoint(x: targetX, y: targetY)
        }

        if panel.frame.origin != origin {
            panel.setFrameOrigin(origin)
        }
    }

    /// Clear stale TCC entries for `ai.digby.desktop` only and reopen the app so
    /// re-signed builds can cleanly re-prompt.
    static func resetAndRelaunch() {
        let bundleId = Bundle.main.bundleIdentifier ?? "ai.digby.desktop"
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
        proc.arguments = ["reset", "All", bundleId]
        try? proc.run()
        proc.waitUntilExit()
        relaunch(delaySeconds: 1.0)
    }

    /// Schedule a clean reopen of this `.app` bundle and terminate the current process.
    static func relaunch(delaySeconds: Double = 1.2) {
        scheduleRelaunchProcess(bundlePath: Bundle.main.bundlePath, delaySeconds: delaySeconds)
        NSApp.terminate(nil)
    }

    /// Spawn a detached shell helper that reopens `bundlePath` after `delaySeconds`.
    static func scheduleRelaunchProcess(bundlePath: String, delaySeconds: Double = 1.5) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        let delayStr = String(format: "%.1f", max(0.5, min(5.0, delaySeconds)))
        proc.arguments = ["-c", "sleep \(delayStr); /usr/bin/open \"$0\"", bundlePath]
        try? proc.run()
    }

    /// Pure decision helper: returns true ONLY when a `kAEQuitApplication` Apple
    /// Event originated from macOS System Settings (`com.apple.systempreferences` /
    /// `com.apple.Settings`) rather than a user `⌘Q` / Dock quit.
    static func shouldAutoRelaunchOnTerminate(
        eventID: AEEventID,
        senderPid: pid_t,
        ownPid: pid_t,
        resolveBundleId: (pid_t) -> String?
    ) -> Bool {
        guard eventID == AEEventID(kAEQuitApplication) else { return false }
        guard senderPid > 0, senderPid != ownPid else { return false }
        guard let senderBundle = resolveBundleId(senderPid) else { return false }
        return senderBundle == "com.apple.systempreferences" || senderBundle == "com.apple.Settings"
    }

    /// Inspect `NSAppleEventManager.shared().currentAppleEvent` inside
    /// `applicationShouldTerminate` and schedule auto-relaunch if System Settings
    /// terminated Digby to apply a Screen Recording grant.
    static func handleSystemSettingsTerminateIfNeeded() {
        guard let event = NSAppleEventManager.shared().currentAppleEvent else { return }
        let senderPid = event.attributeDescriptor(forKeyword: AEKeyword(keySenderPIDAttr))?.int32Value ?? 0
        let shouldRelaunch = shouldAutoRelaunchOnTerminate(
            eventID: event.eventID,
            senderPid: senderPid,
            ownPid: getpid(),
            resolveBundleId: { pid in
                NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
            }
        )
        if shouldRelaunch {
            scheduleRelaunchProcess(bundlePath: Bundle.main.bundlePath, delaySeconds: 1.5)
        }
    }
}

private struct DigbyPermissionHelperView: View {
    let kind: PermissionHelper.Kind
    let onClose: () -> Void
    @State private var granted: Bool

    init(kind: PermissionHelper.Kind, initiallyGranted: Bool, onClose: @escaping () -> Void) {
        self.kind = kind
        self.onClose = onClose
        self._granted = State(initialValue: initiallyGranted)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 8) {
                Text(granted ? "\(kind.rawValue) is enabled" : "Drag Digby into the \(kind.rawValue) list")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(.primary)
                Spacer()
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(.secondary)
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
            }

            HStack(spacing: 12) {
                HStack(spacing: 8) {
                    Image(nsImage: NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath))
                        .resizable()
                        .frame(width: 34, height: 34)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Digby")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundColor(.primary)
                        Text("Drag to System Settings")
                            .font(.system(size: 10.5))
                            .foregroundColor(.secondary)
                    }
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color(NSColor.controlBackgroundColor))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(
                            Color.accentColor.opacity(0.65),
                            style: StrokeStyle(lineWidth: 1, dash: [4, 3])
                        )
                )
                .onDrag {
                    NSItemProvider(object: Bundle.main.bundleURL as NSURL)
                }

                Image(systemName: granted ? "checkmark.circle.fill" : "arrow.up.circle")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundColor(granted ? Color(NSColor.systemGreen) : .secondary)

                Spacer()
            }

            Text(
                granted
                    ? (kind == .screenRecording
                        ? "Reopen Digby so Screen Recording takes effect."
                        : "All set — Digby can now act seamlessly.")
                    : "Already listed? Just toggle Digby on above."
            )
            .font(.system(size: 11.5))
            .foregroundColor(.secondary)
            .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                if kind == .screenRecording {
                    Button(granted ? "Reopen Digby" : "Switched on? Reopen Digby") {
                        PermissionHelper.relaunch()
                    }
                    .controlSize(.small)
                }
                if !granted {
                    Button("On but not detected? Reset & reopen") {
                        PermissionHelper.resetAndRelaunch()
                    }
                    .buttonStyle(.link)
                    .font(.system(size: 11))
                }
                Spacer()
            }
        }
        .padding(14)
        .frame(width: 356)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(Color(NSColor.windowBackgroundColor).opacity(0.96))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.14), lineWidth: 1)
        )
        .onReceive(NotificationCenter.default.publisher(for: .digbyPermissionGranted)) { note in
            guard (note.object as? String) == kind.rawValue, !granted else { return }
            granted = true
            if kind == .accessibility {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                    onClose()
                }
            }
        }
    }
}
