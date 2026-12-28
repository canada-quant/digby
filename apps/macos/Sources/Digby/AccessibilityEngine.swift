import ApplicationServices
import Cocoa
import Foundation

// ── In-Process Swift Accessibility Engine ────────────────────────────────────
// Brings DigbyAX directly into Digby.app (zero subprocess fork/exec overhead)
// with three major upgrades:
//   1. Transient-first traversal: open menus, popovers, sheets, and dialogs
//      are walked BEFORE the main window so element caps never truncate active
//      dropdown menus or confirmation dialogs.
//   2. Secret-scrubbing label filter (`cleanName`): strips emails, URLs, API
//      key prefixes, OTP/6+ digit sequences, and password/secret keywords from
//      labels before they reach any model; hard-refuses AXSecureTextField.
//   3. Direct in-process AX actions: AXPress (strict anti-double-click: NEVER
//      auto-falls back to synthetic click on timeout), AXShowMenu, set_value
//      (with 200ms Chromium/Electron async settle polling), focus, locate, and
//      instant AX `placeWindow` (size → position → size).

final class AccessibilityEngine {
    static let shared = AccessibilityEngine()

    struct Limits {
        var maxDepth: Int = 30
        var maxElements: Int = 300
        var maxVisited: Int = 2500
        var timeoutMs: Int = 1500
        var maxText: Int = 120
    }

    struct AXElementDTO {
        let path: String
        let depth: Int
        let role: String
        let subrole: String?
        let title: String?
        let description: String?
        let value: String?
        let valueTruncated: Bool?
        let secure: Bool
        let frame: CGRect
        let enabled: Bool?
        let focused: Bool?
        let actions: [String]

        func toJSON(displayOrigin: CGPoint, scaleX: Double, scaleY: Double) -> [String: Any] {
            let boxX = Int(round((Double(frame.origin.x) - Double(displayOrigin.x)) * scaleX))
            let boxY = Int(round((Double(frame.origin.y) - Double(displayOrigin.y)) * scaleY))
            let boxW = max(1, Int(round(Double(frame.size.width) * scaleX)))
            let boxH = max(1, Int(round(Double(frame.size.height) * scaleY)))
            var obj: [String: Any] = [
                "path": path,
                "depth": depth,
                "role": role,
                "frame": [
                    "x": Double(frame.origin.x),
                    "y": Double(frame.origin.y),
                    "w": Double(frame.size.width),
                    "h": Double(frame.size.height),
                ],
                "box": [
                    "x": boxX,
                    "y": boxY,
                    "w": boxW,
                    "h": boxH,
                ],
                "actions": actions,
            ]
            if let subrole = subrole { obj["subrole"] = subrole }
            if let title = title { obj["title"] = title }
            if let description = description { obj["description"] = description }
            if let value = value { obj["value"] = value }
            if let valueTruncated = valueTruncated { obj["valueTruncated"] = valueTruncated }
            if secure { obj["secure"] = true }
            if let enabled = enabled { obj["enabled"] = enabled }
            if let focused = focused { obj["focused"] = focused }
            return obj
        }
    }

    struct TreeSnapshot {
        let ok: Bool
        let pid: pid_t
        let appName: String
        let bundleIdentifier: String?
        let windowTitle: String?
        let windowFrame: CGRect?
        let elements: [AXElementDTO]
        let truncated: Bool
        let elapsedMs: Int
        let status: String
    }

    struct ActResult {
        let ok: Bool
        let performed: String?
        let note: String?
        let error: String?
        let frame: CGRect?
        /// True when AXPress itself timed out — callers MUST NOT fall back to a
        /// synthetic mouse click (prevents double-submitting forms or payments).
        let timedOut: Bool
    }

    // MARK: - Secret Scrubbing for Labels (Pure, Unit-Tested)

    private static let secretKeywordRegex = try! NSRegularExpression(
        pattern: #"\b(?:password|passcode|passwd|secret|api[_\-\s]?key|access[_\-\s]?token|otp|cvv|cvc|ssn)\b"#,
        options: [.caseInsensitive]
    )
    private static let tokenPrefixRegex = try! NSRegularExpression(
        pattern: #"\b(?:sk-[A-Za-z0-9_\-]{6,}|ghp_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9\-]{8,}|AIza[A-Za-z0-9_\-]{10,})\b"#,
        options: []
    )
    private static let longTokenRegex = try! NSRegularExpression(
        pattern: #"[A-Za-z0-9_\-]{26,}"#,
        options: []
    )
    private static let sixDigitsRegex = try! NSRegularExpression(
        pattern: #"\b\d{6,}\b"#,
        options: []
    )

    /// Scrub potentially sensitive strings (emails, URLs, API tokens, 6+ digit codes,
    /// password keywords) from UI element labels before sending to any vision model.
    static func cleanName(_ raw: String?, maxLength: Int = 96) -> String? {
        guard let raw = raw else { return nil }
        // Strip ASCII control & format characters
        let filteredScalars = raw.unicodeScalars.filter { scalar in
            if scalar.value < 0x20 || scalar.value == 0x7F { return false }
            let cat = scalar.properties.generalCategory
            return cat != .format && cat != .control
        }
        let cleaned = String(String.UnicodeScalarView(filteredScalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, cleaned.count <= maxLength else { return nil }

        let lower = cleaned.lowercased()
        if lower.contains("@") && lower.contains(".") { return nil }
        if lower.contains("http://") || lower.contains("https://") { return nil }

        let ns = cleaned as NSString
        let range = NSRange(location: 0, length: ns.length)
        if secretKeywordRegex.firstMatch(in: cleaned, options: [], range: range) != nil { return nil }
        if tokenPrefixRegex.firstMatch(in: cleaned, options: [], range: range) != nil { return nil }
        if longTokenRegex.firstMatch(in: cleaned, options: [], range: range) != nil { return nil }
        if sixDigitsRegex.firstMatch(in: cleaned, options: [], range: range) != nil { return nil }

        return cleaned
    }

    // MARK: - Transient-First Tree Snapshot

    private static let transientRoles: Set<String> = [
        "AXMenu", "AXPopover", "AXSheet", "AXDialog", "AXSystemDialog",
    ]
    private static let actionableRoles: Set<String> = [
        "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXSearchField",
        "AXComboBox", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton",
        "AXMenuItem", "AXMenuBarItem", "AXTab", "AXTabGroup", "AXSlider",
        "AXSwitch", "AXDisclosureTriangle", "AXIncrementor", "AXStaticText",
        "AXHeading", "AXRow", "AXCell", "AXSecureTextField",
    ]
    private static let valueReadableRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox",
        "AXCheckBox", "AXRadioButton", "AXSwitch", "AXSlider", "AXPopUpButton",
    ]

    func captureTree(
        pid explicitPid: pid_t? = nil,
        limits: Limits = Limits(),
        scrubLabels: Bool = true
    ) -> TreeSnapshot {
        let t0 = ProcessInfo.processInfo.systemUptime
        guard AXIsProcessTrusted() else {
            return TreeSnapshot(
                ok: false, pid: 0, appName: "", bundleIdentifier: nil,
                windowTitle: nil, windowFrame: nil, elements: [],
                truncated: false, elapsedMs: 0,
                status: "accessibility elements unavailable: Accessibility permission not granted"
            )
        }

        let targetApp: NSRunningApplication?
        if let p = explicitPid, p > 0 {
            targetApp = NSRunningApplication(processIdentifier: p)
        } else {
            targetApp = NSWorkspace.shared.frontmostApplication
        }
        guard let app = targetApp else {
            return TreeSnapshot(
                ok: false, pid: 0, appName: "", bundleIdentifier: nil,
                windowTitle: nil, windowFrame: nil, elements: [],
                truncated: false, elapsedMs: 0,
                status: "accessibility elements unavailable: no frontmost application"
            )
        }

        let pid = app.processIdentifier
        let appName = app.localizedName ?? "App"
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.15)

        var focusedWinRef: CFTypeRef?
        let focusedWin: AXUIElement? = (AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedWinRef) == .success)
            ? (focusedWinRef.map { $0 as! AXUIElement })
            : nil

        let windowTitle = focusedWin.flatMap { readString($0, kAXTitleAttribute as CFString) }
        let windowFrame = focusedWin.flatMap { readFrame($0) }

        let deadline = t0 + Double(limits.timeoutMs) / 1000.0
        var out: [AXElementDTO] = []
        var visited = 0
        var truncated = false

        // Focused element reference for marking `focused: true`
        var focusedElRef: CFTypeRef?
        let focusedEl: AXUIElement? = (AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focusedElRef) == .success)
            ? (focusedElRef.map { $0 as! AXUIElement })
            : nil

        func walk(_ el: AXUIElement, path: String, depth: Int) {
            guard depth <= limits.maxDepth else { return }
            if visited >= limits.maxVisited || out.count >= limits.maxElements || ProcessInfo.processInfo.systemUptime >= deadline {
                truncated = true
                return
            }
            visited += 1
            AXUIElementSetMessagingTimeout(el, DesktopSafety.axMessagingTimeoutSec)

            let role = readString(el, kAXRoleAttribute as CFString) ?? ""
            let subrole = readString(el, kAXSubroleAttribute as CFString)
            let isSecure = DesktopSafety.isSecureRole(role: role, subrole: subrole ?? "")

            let frame = readFrame(el)
            let hasValidFrame = frame != nil
                && frame!.origin.x.isFinite && frame!.origin.y.isFinite
                && frame!.size.width >= 2 && frame!.size.height >= 2

            if hasValidFrame && (Self.actionableRoles.contains(role) || isSecure) {
                let rawTitle = readString(el, kAXTitleAttribute as CFString)
                let rawDesc = readString(el, kAXDescriptionAttribute as CFString)
                let title = scrubLabels ? Self.cleanName(rawTitle, maxLength: limits.maxText) : rawTitle
                let desc = scrubLabels ? Self.cleanName(rawDesc, maxLength: limits.maxText) : rawDesc

                var value: String? = nil
                var valueTruncated: Bool? = nil
                if !isSecure && Self.valueReadableRoles.contains(role) {
                    if let rawVal = readString(el, kAXValueAttribute as CFString) {
                        let cleaned = scrubLabels ? Self.cleanName(rawVal, maxLength: limits.maxText) : rawVal
                        if let cleaned = cleaned {
                            if cleaned.count > limits.maxText {
                                value = String(cleaned.prefix(limits.maxText))
                                valueTruncated = true
                            } else {
                                value = cleaned
                            }
                        }
                    }
                }

                let actions = readActions(el)
                let enabled = readBool(el, kAXEnabledAttribute as CFString)
                let isFocused: Bool? = focusedEl.map { CFEqual($0, el) }

                let hasText = (title != nil || desc != nil || value != nil)
                if hasText || !actions.isEmpty || isSecure {
                    out.append(AXElementDTO(
                        path: path,
                        depth: depth,
                        role: role,
                        subrole: subrole,
                        title: title,
                        description: desc,
                        value: value,
                        valueTruncated: valueTruncated,
                        secure: isSecure,
                        frame: frame!,
                        enabled: enabled,
                        focused: isFocused == true ? true : nil,
                        actions: actions
                    ))
                }
            }

            if isSecure { return } // Never descend into password fields

            let children = readChildren(el)
            guard !children.isEmpty else { return }
            for (idx, child) in children.enumerated() {
                if visited >= limits.maxVisited || out.count >= limits.maxElements || ProcessInfo.processInfo.systemUptime >= deadline {
                    truncated = true
                    break
                }
                walk(child, path: "\(path).\(idx)", depth: depth + 1)
            }
        }

        // 1. Transient roots FIRST (open menus, popovers, sheets, dialogs) so caps
        //    never drop an active menu or dialog!
        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let wins = winsRef as? [AXUIElement] {
            for (wi, w) in wins.enumerated() {
                let r = readString(w, kAXRoleAttribute as CFString) ?? ""
                let sr = readString(w, kAXSubroleAttribute as CFString) ?? ""
                if Self.transientRoles.contains(r) || Self.transientRoles.contains(sr) {
                    walk(w, path: "t\(wi)", depth: 0)
                }
            }
        }

        // 2. Focused window ("w")
        if let fw = focusedWin {
            walk(fw, path: "w", depth: 0)
        }

        // 3. Menu bar ("m")
        var mbRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXMenuBarAttribute as CFString, &mbRef) == .success,
           let mb = mbRef {
            walk(mb as! AXUIElement, path: "m", depth: 0)
        }

        let elapsedMs = Int((ProcessInfo.processInfo.systemUptime - t0) * 1000.0)
        return TreeSnapshot(
            ok: true,
            pid: pid,
            appName: appName,
            bundleIdentifier: app.bundleIdentifier,
            windowTitle: windowTitle,
            windowFrame: windowFrame,
            elements: out,
            truncated: truncated,
            elapsedMs: elapsedMs,
            status: "accessibility tree: \(out.count) elements from \(appName) (\(elapsedMs)ms)"
        )
    }

    // MARK: - Direct In-Process AX Action Execution

    func act(
        pid: pid_t,
        path: String,
        action: String,
        value: String? = nil,
        expectRole: String? = nil,
        expectSubrole: String? = nil,
        expectTitle: String? = nil
    ) -> ActResult {
        guard AXIsProcessTrusted() else {
            return ActResult(ok: false, performed: nil, note: nil, error: "Accessibility permission not granted", frame: nil, timedOut: false)
        }
        guard let el = resolve(pid: pid, path: path) else {
            return ActResult(ok: false, performed: nil, note: nil, error: "AX_STALE: element at path '\(path)' no longer exists", frame: nil, timedOut: false)
        }
        AXUIElementSetMessagingTimeout(el, 0.25)

        let role = readString(el, kAXRoleAttribute as CFString) ?? ""
        let subrole = readString(el, kAXSubroleAttribute as CFString) ?? ""
        let title = readString(el, kAXTitleAttribute as CFString) ?? ""
        let frame = readFrame(el)

        if DesktopSafety.isSecureRole(role: role, subrole: subrole) {
            return ActResult(ok: false, performed: nil, note: nil, error: "AX_REFUSED: cannot act on AXSecureTextField", frame: frame, timedOut: false)
        }
        if let expR = expectRole, !expR.isEmpty, expR != role {
            return ActResult(ok: false, performed: nil, note: nil, error: "AX_STALE: role changed (\(expR) -> \(role))", frame: frame, timedOut: false)
        }
        if let expS = expectSubrole, !expS.isEmpty, expS != subrole {
            return ActResult(ok: false, performed: nil, note: nil, error: "AX_STALE: subrole changed (\(expS) -> \(subrole))", frame: frame, timedOut: false)
        }
        if let expT = expectTitle, !expT.isEmpty, !title.isEmpty, expT != title {
            return ActResult(ok: false, performed: nil, note: nil, error: "AX_STALE: title changed (\(expT) -> \(title))", frame: frame, timedOut: false)
        }

        switch action {
        case "locate":
            return ActResult(ok: true, performed: "locate", note: nil, error: nil, frame: frame, timedOut: false)

        case "focus":
            let err = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            return ActResult(
                ok: err == .success,
                performed: err == .success ? "focus" : nil,
                note: nil,
                error: err == .success ? nil : "AX focus failed (\(err.rawValue))",
                frame: frame,
                timedOut: err == .cannotComplete
            )

        case "set_value":
            let valStr = value ?? ""
            _ = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, valStr as CFString)
            if err != .success {
                return ActResult(ok: false, performed: nil, note: nil, error: "AX set_value failed (\(err.rawValue))", frame: frame, timedOut: err == .cannotComplete)
            }
            // Poll AXValue up to 200ms so async Chromium/Electron fields settle cleanly.
            let settleDeadline = ProcessInfo.processInfo.systemUptime + 0.20
            var settled = false
            while ProcessInfo.processInfo.systemUptime < settleDeadline {
                let current = (readString(el, kAXValueAttribute as CFString) ?? "")
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\n"))
                if current == valStr.trimmingCharacters(in: CharacterSet(charactersIn: "\n")) {
                    settled = true
                    break
                }
                Thread.sleep(forTimeInterval: 0.01)
            }
            return ActResult(
                ok: true,
                performed: "set_value",
                note: settled ? nil : "set_value sent (async field still settling)",
                error: nil,
                frame: frame,
                timedOut: false
            )

        default:
            // AXPress, AXShowMenu, AXConfirm, AXCancel, AXIncrement, AXDecrement, etc.
            let axAction = action.hasPrefix("AX") ? action : (action == "show_menu" ? "AXShowMenu" : "AXPress")
            let err = AXUIElementPerformAction(el, axAction as CFString)
            if err == .success {
                return ActResult(ok: true, performed: axAction, note: nil, error: nil, frame: frame, timedOut: false)
            }
            let timedOut = (err == .cannotComplete)
            return ActResult(
                ok: false,
                performed: nil,
                note: timedOut ? "AX action timed out — no fallback click issued to prevent double-submit" : nil,
                error: "\(axAction) failed (\(err.rawValue))",
                frame: frame,
                timedOut: timedOut
            )
        }
    }

    // MARK: - Instant AX Window Placement (size → position → size)

    /// Move and resize an app's frontmost window instantaneously via Accessibility
    /// (`size → position → size` defeats apps that clamp size against old display bounds).
    func placeWindow(pid: pid_t, frame target: CGRect) -> ActResult {
        guard AXIsProcessTrusted() else {
            return ActResult(ok: false, performed: nil, note: nil, error: "Accessibility permission not granted", frame: nil, timedOut: false)
        }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.25)

        var winRef: CFTypeRef?
        var win: AXUIElement? = nil
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
           let w = winRef {
            win = (w as! AXUIElement)
        } else if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winRef) == .success,
                  let list = winRef as? [AXUIElement], let first = list.first {
            win = first
        }
        guard let windowEl = win else {
            return ActResult(ok: false, performed: nil, note: nil, error: "No accessible window found for pid \(pid)", frame: nil, timedOut: false)
        }

        AXUIElementSetMessagingTimeout(windowEl, 0.25)
        var size = target.size
        var origin = target.origin
        if let sizeVal = AXValueCreate(.cgSize, &size) {
            _ = AXUIElementSetAttributeValue(windowEl, kAXSizeAttribute as CFString, sizeVal)
        }
        if let posVal = AXValueCreate(.cgPoint, &origin) {
            let posErr = AXUIElementSetAttributeValue(windowEl, kAXPositionAttribute as CFString, posVal)
            if posErr != .success {
                return ActResult(ok: false, performed: nil, note: nil, error: "Failed to move window (\(posErr.rawValue))", frame: readFrame(windowEl), timedOut: posErr == .cannotComplete)
            }
        }
        if let sizeVal2 = AXValueCreate(.cgSize, &size) {
            _ = AXUIElementSetAttributeValue(windowEl, kAXSizeAttribute as CFString, sizeVal2)
        }

        let actual = readFrame(windowEl)
        return ActResult(ok: true, performed: "place_window", note: nil, error: nil, frame: actual, timedOut: false)
    }

    // MARK: - Path Resolution & Attribute Helpers

    private func resolve(pid: pid_t, path: String) -> AXUIElement? {
        let parts = path.split(separator: ".")
        guard let rootToken = parts.first else { return nil }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.25)

        var current: AXUIElement? = nil
        if rootToken == "w" {
            var ref: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &ref) == .success, let obj = ref {
                current = (obj as! AXUIElement)
            }
        } else if rootToken == "m" {
            var ref: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXMenuBarAttribute as CFString, &ref) == .success, let obj = ref {
                current = (obj as! AXUIElement)
            }
        } else if rootToken.hasPrefix("t"), let wi = Int(rootToken.dropFirst()) {
            var ref: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &ref) == .success,
               let wins = ref as? [AXUIElement], wi >= 0, wi < wins.count {
                current = wins[wi]
            }
        }

        guard var node = current else { return nil }
        for seg in parts.dropFirst() {
            guard let idx = Int(seg), idx >= 0 else { return nil }
            let children = readChildren(node)
            guard idx < children.count else { return nil }
            node = children[idx]
        }
        return node
    }

    private func readChildren(_ el: AXUIElement) -> [AXUIElement] {
        var visRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXVisibleChildrenAttribute as CFString, &visRef) == .success,
           let vis = visRef as? [AXUIElement], !vis.isEmpty {
            return vis
        }
        var ref: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &ref) == .success,
           let list = ref as? [AXUIElement] {
            return list
        }
        return []
    }

    private func readString(_ el: AXUIElement, _ attr: CFString) -> String? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &ref) == .success else { return nil }
        if let s = ref as? String { return s }
        if let n = ref as? NSNumber { return n.stringValue }
        return nil
    }

    private func readBool(_ el: AXUIElement, _ attr: CFString) -> Bool? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &ref) == .success else { return nil }
        return ref as? Bool
    }

    private func readActions(_ el: AXUIElement) -> [String] {
        var namesRef: CFArray?
        guard AXUIElementCopyActionNames(el, &namesRef) == .success,
              let names = namesRef as? [String] else { return [] }
        return names
    }

    private func readFrame(_ el: AXUIElement) -> CGRect? {
        var posRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
              let posVal = posRef else { return nil }
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let sizeVal = sizeRef else { return nil }
        var origin = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(posVal as! AXValue, .cgPoint, &origin),
              AXValueGetValue(sizeVal as! AXValue, .cgSize, &size) else { return nil }
        return CGRect(origin: origin, size: size)
    }
}
