import ApplicationServices
import Cocoa
import Darwin
import Foundation

// ── Digby Live Desktop Safety Primitives ─────────────────────────────────────
// Foundational macOS safety invariants shared by SystemDictation, SecureFieldMask,
// and the native Digby Live computer-use engine:
//   1. Private CGEventSource + .eventSourceUserData tagging so agent input never
//      inherits physical user modifier state and human takeover detection is
//      100% deterministic (zero false positives).
//   2. BSD ProcessIdentity (pid + startSec + startUsec) to defeat PID reuse.
//   3. AX secure-field detection (80ms element-scoped timeout; never mutates the
//      system-wide AX messaging timeout).
//   4. Sensitive-app denylist for autonomous desktop control.
//   5. Hard-blocked macOS session chords (Lock Screen / Log Out / Force Quit)
//      that even CGEventPostToPid can trigger on loginwindow.

enum DesktopSafety {
    /// Unique 64-bit signature ("DIGBYLIV") stamped on every CGEvent synthesized by Digby.
    static let eventTag: Int64 = 0x4449_4742_594C_4956

    /// Element-scoped AX timeout so a hung app cannot stall capture or focus checks.
    static let axMessagingTimeoutSec: Float = 0.08

    /// Create an isolated private CGEventSource so synthesized input never leaks
    /// physical modifier keys held by the user.
    static func makePrivateEventSource() -> CGEventSource? {
        guard let src = CGEventSource(stateID: .privateState) else { return nil }
        src.localEventsSuppressionInterval = 0
        return src
    }

    /// Stamp a synthetic CGEvent so takeover monitors can distinguish Digby from the user.
    static func tagEvent(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: eventTag)
    }

    /// True if `event` was synthesized by Digby rather than physical human input.
    static func isDigbySyntheticEvent(_ event: CGEvent) -> Bool {
        return event.getIntegerValueField(.eventSourceUserData) == eventTag
    }

    // MARK: - Process Identity (Anti-PID-Reuse)

    struct ProcessIdentity: Codable, Equatable, Hashable {
        let pid: pid_t
        let startSec: Int64
        let startUsec: Int32

        static func capture(pid: pid_t) -> ProcessIdentity? {
            guard pid > 0 else { return nil }
            var info = kinfo_proc()
            var size = MemoryLayout<kinfo_proc>.stride
            var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
            let rc = sysctl(&mib, UInt32(mib.count), &info, &size, nil, 0)
            guard rc == 0, size > 0 else { return nil }
            let start = info.kp_proc.p_starttime
            return ProcessIdentity(
                pid: pid,
                startSec: Int64(start.tv_sec),
                startUsec: Int32(start.tv_usec)
            )
        }

        func isAliveAndSameProcess() -> Bool {
            guard let current = ProcessIdentity.capture(pid: pid) else { return false }
            return current == self
        }
    }

    // MARK: - AX Secure Field Classification

    /// Pure classification helper so unit tests can verify every role/subrole shape.
    static func isSecureRole(role: String, subrole: String) -> Bool {
        let r = role.trimmingCharacters(in: .whitespacesAndNewlines)
        let s = subrole.trimmingCharacters(in: .whitespacesAndNewlines)
        return r == "AXSecureTextField" || s == "AXSecureTextField"
    }

    /// Query role + subrole on an AXUIElement with a bounded 80ms per-element timeout.
    static func isSecureElement(_ element: AXUIElement) -> Bool {
        AXUIElementSetMessagingTimeout(element, axMessagingTimeoutSec)
        var roleRef: CFTypeRef?
        let roleErr = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleRef)
        let role = (roleErr == .success) ? (roleRef as? String ?? "") : ""

        var subroleRef: CFTypeRef?
        let subroleErr = AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subroleRef)
        let subrole = (subroleErr == .success) ? (subroleRef as? String ?? "") : ""

        return isSecureRole(role: role, subrole: subrole)
    }

    // MARK: - Sensitive-App Denylist (Autonomous CUA Boundary)

    static let defaultSensitiveBundleIDs: Set<String> = [
        "com.apple.Terminal",
        "com.googlecode.iterm2",
        "dev.warp.Warp-Stable",
        "com.mitchellh.ghostty",
        "net.kovidgoyal.kitty",
        "org.alacritty",
        "com.apple.ScriptEditor2",
        "com.apple.Automator",
        "com.apple.keychainaccess",
        "com.apple.Passwords",
        "com.1password.1password",
        "com.agilebits.onepassword7",
        "com.bitwarden.desktop",
        "org.keepassxc.keepassxc",
        "com.apple.systempreferences",
        "com.apple.Settings",
        "com.apple.SecurityAgent",
        "com.apple.loginwindow",
    ]

    static let defaultSensitiveAppNames: Set<String> = [
        "terminal",
        "iterm",
        "iterm2",
        "warp",
        "ghostty",
        "kitty",
        "alacritty",
        "script editor",
        "automator",
        "keychain access",
        "passwords",
        "1password",
        "bitwarden",
        "keepassxc",
        "system settings",
        "system preferences",
        "securityagent",
        "loginwindow",
    ]

    /// True if autonomous computer-use input must not target this app without explicit
    /// user approval / override. Never blocks user-initiated manual SystemDictation.
    static func isSensitiveApp(
        bundleIdentifier: String?,
        appName: String?,
        ownBundleIdentifier: String? = Bundle.main.bundleIdentifier
    ) -> Bool {
        if let bid = bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines), !bid.isEmpty {
            if let own = ownBundleIdentifier, bid == own { return true }
            if defaultSensitiveBundleIDs.contains(bid) { return true }
        }
        if let name = appName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !name.isEmpty {
            if defaultSensitiveAppNames.contains(name) { return true }
        }
        return false
    }

    // MARK: - Hard-Blocked macOS Session Chords

    /// Pure check by key name + lowercased modifier names (`cmd`, `ctrl`, `opt`, `shift`).
    /// Blocks Lock Screen, Log Out, Force Quit, and Power chords unconditionally.
    static func isBlockedSystemChord(keyName: String, modifiers: Set<String>) -> Bool {
        let key = keyName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let hasCmd = modifiers.contains("cmd") || modifiers.contains("command") || modifiers.contains("meta")
        let hasCtrl = modifiers.contains("ctrl") || modifiers.contains("control")
        let hasOpt = modifiers.contains("opt") || modifiers.contains("option") || modifiers.contains("alt")
        let hasShift = modifiers.contains("shift")

        // Ctrl+Cmd+Q (Lock Screen)
        if key == "q" && hasCmd && hasCtrl { return true }
        // Cmd+Shift+Q / Cmd+Opt+Shift+Q (Log Out)
        if key == "q" && hasCmd && hasShift { return true }
        // Cmd+Opt+Esc (Force Quit dialog)
        if (key == "esc" || key == "escape") && hasCmd && hasOpt { return true }
        // Power / Eject sleep/restart/shutdown chords
        if (key == "power" || key == "eject") && (hasCtrl || (hasCmd && hasOpt)) { return true }
        return false
    }

    /// KeyCode + CGEventFlags overload for direct CGEvent validation before dispatch.
    static func isBlockedSystemChord(keyCode: CGKeyCode, flags: CGEventFlags) -> Bool {
        var mods = Set<String>()
        if flags.contains(.maskCommand) { mods.insert("cmd") }
        if flags.contains(.maskControl) { mods.insert("ctrl") }
        if flags.contains(.maskAlternate) { mods.insert("opt") }
        if flags.contains(.maskShift) { mods.insert("shift") }

        let keyName: String
        switch keyCode {
        case 12: keyName = "q"       // kVK_ANSI_Q
        case 53: keyName = "escape"  // kVK_Escape
        default:
            // Also check layout-resolved character for 'q' (e.g. AZERTY where Q is keyCode 0).
            if let ch = KeyboardLayoutResolver.shared.asciiCharacter(forKeyCode: keyCode), ch == "q" {
                keyName = "q"
            } else {
                return false
            }
        }
        return isBlockedSystemChord(keyName: keyName, modifiers: mods)
    }

    // MARK: - Geometry Normalization for Redaction Rects

    /// Filter invalid rects, expand by `padding`, and clamp to `bounds`.
    static func normalizeRects(_ rects: [CGRect], padding: CGFloat, within bounds: CGRect) -> [CGRect] {
        guard bounds.width > 0, bounds.height > 0 else { return [] }
        var out: [CGRect] = []
        for raw in rects {
            let finite = raw.origin.x.isFinite && raw.origin.y.isFinite
                && raw.size.width.isFinite && raw.size.height.isFinite
            guard finite, raw.size.width > 0, raw.size.height > 0 else { continue }
            let padded = raw.insetBy(dx: -padding, dy: -padding)
            let clipped = padded.intersection(bounds)
            guard !clipped.isNull, !clipped.isEmpty, clipped.width > 0, clipped.height > 0 else { continue }
            out.append(clipped)
        }
        return out
    }
}
