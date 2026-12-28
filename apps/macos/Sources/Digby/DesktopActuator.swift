import ApplicationServices
import Carbon
import Cocoa
import CoreGraphics
import Foundation

// ── Native Swift macOS Desktop Actuation Engine ──────────────────────────────
// Replaces `osascript -l JavaScript` subprocess spawns with sub-millisecond
// in-process CGEvent & AXUIElement execution supporting:
//   - Three modes: `drive` (interactive cursor), `background` (AX-first +
//     CGEventPostToPid with fields 91/92 + ProcessIdentity), `guide` (hard
//     read-only refusal in Swift for all mutating actions)
//   - Private CGEventSource + DesktopSafety.eventTag on every synthetic event
//   - Sensitive-app denylist, hard-blocked system chords, AX secure-field block
//   - Pre-click 16×10 TOCTOU patch verification
//   - Finder-safe drag (deltas + pre-drag hold + drop wiggle), freehand `path`,
//     game key `hold` (50ms autorepeat ≤5s), `hover`, grapheme-safe Unicode
//     `type` with per-chunk AX focus & secure check, Carbon UCKeyTranslate `key`,
//     smart `open`, and instant AX `window` tiling.

final class DesktopActuator {
    static let shared = DesktopActuator()

    enum ExecutionMode: String {
        case drive
        case background
        case guide
    }

    struct ActionOutcome {
        let ok: Bool
        let note: String?
        let error: String?
        let blockedByPolicy: Bool
    }

    /// Private AppKit window-routing fields for background `CGEventPostToPid` clicks.
    private static let fieldWindowUnderMouse = CGEventField(rawValue: 91)!
    private static let fieldWindowCanHandle = CGEventField(rawValue: 92)!

    private var lastPostedPoint: CGPoint = CGEvent(source: nil)?.location ?? .zero
    private var cancelled = false
    private var activeDriveDepth = 0
    private var heldKeys: Set<CGKeyCode> = []
    private var heldMouseButtons: Set<CGMouseButton> = []
    private let cancelLock = NSLock()

    /// True while Drive-mode synthetic HID input is actively executing.
    var isActivelyDriving: Bool {
        cancelLock.lock()
        let v = activeDriveDepth > 0
        cancelLock.unlock()
        return v
    }

    private func beginDriveInput(_ mode: ExecutionMode) {
        guard mode == .drive else { return }
        cancelLock.lock()
        activeDriveDepth += 1
        cancelLock.unlock()
    }

    private func endDriveInput(_ mode: ExecutionMode) {
        guard mode == .drive else { return }
        cancelLock.lock()
        activeDriveDepth = max(0, activeDriveDepth - 1)
        cancelLock.unlock()
    }

    private func trackHeldKey(_ code: CGKeyCode, down: Bool) {
        cancelLock.lock()
        if down { heldKeys.insert(code) } else { heldKeys.remove(code) }
        cancelLock.unlock()
    }

    private func trackHeldMouse(_ button: CGMouseButton, down: Bool) {
        cancelLock.lock()
        if down { heldMouseButtons.insert(button) } else { heldMouseButtons.remove(button) }
        cancelLock.unlock()
    }

    /// Release any held keys or mouse buttons immediately (called on cancel, Double-Esc,
    /// human takeover, or WebSocket disconnect so drags/game-holds never stick).
    func releaseAllHeldInputs() {
        cancelLock.lock()
        let keys = Array(heldKeys)
        let buttons = Array(heldMouseButtons)
        heldKeys.removeAll()
        heldMouseButtons.removeAll()
        let loc = lastPostedPoint
        cancelLock.unlock()

        guard !keys.isEmpty || !buttons.isEmpty,
              let src = DesktopSafety.makePrivateEventSource() else { return }

        for keyCode in keys {
            if let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) {
                up.flags = []
                DesktopSafety.tagEvent(up)
                up.post(tap: .cghidEventTap)
            }
        }
        for button in buttons {
            let upType: CGEventType = (button == .right) ? .rightMouseUp : .leftMouseUp
            if let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: loc, mouseButton: button) {
                DesktopSafety.tagEvent(up)
                up.post(tap: .cghidEventTap)
            }
        }
    }

    func cancelCurrentWork() {
        cancelLock.lock()
        cancelled = true
        cancelLock.unlock()
        releaseAllHeldInputs()
    }

    func resetCancel() {
        cancelLock.lock()
        cancelled = false
        cancelLock.unlock()
    }

    var isCancelled: Bool {
        cancelLock.lock()
        let v = cancelled
        cancelLock.unlock()
        return v
    }

    // MARK: - Pure Policy Gate (Unit-Tested)

    static func validateModeAndTarget(
        action: String,
        mode: ExecutionMode,
        targetBundleId: String?,
        targetAppName: String?,
        allowSensitiveApp: Bool = false
    ) -> ActionOutcome? {
        let readOnlyActions: Set<String> = ["screenshot", "locate", "annotate", "show_numbers", "wait"]
        if mode == .guide && !readOnlyActions.contains(action) {
            return ActionOutcome(
                ok: false,
                note: nil,
                error: "GUIDE_MODE_READONLY: action '\(action)' is blocked in Guide mode",
                blockedByPolicy: true
            )
        }
        if !readOnlyActions.contains(action) && !allowSensitiveApp {
            if DesktopSafety.isSensitiveApp(bundleIdentifier: targetBundleId, appName: targetAppName) {
                return ActionOutcome(
                    ok: false,
                    note: nil,
                    error: "SENSITIVE_APP_BLOCKED: refusing automated '\(action)' on '\(targetAppName ?? targetBundleId ?? "protected app")'",
                    blockedByPolicy: true
                )
            }
        }
        return nil
    }

    /// Pure focus-drift check for drive-mode input actions: true when the
    /// frontmost app is not the app the model last observed, so the caller
    /// should re-activate `expectedApp` before posting synthetic input. False
    /// when either name is nil/blank (unknown context — never guess) or both
    /// names normalize to the same `normalizedAppKey` (case/whitespace
    /// differences are not drift).
    static func needsFocusRestore(expectedApp: String?, frontmostApp: String?) -> Bool {
        guard let expected = expectedApp?.trimmingCharacters(in: .whitespacesAndNewlines), !expected.isEmpty,
              let front = frontmostApp?.trimmingCharacters(in: .whitespacesAndNewlines), !front.isEmpty else {
            return false
        }
        return Self.normalizedAppKey(expected) != Self.normalizedAppKey(front)
    }

    // MARK: - Coordinate Conversion (Image Pixels -> Quartz Global Points)

    static func imageToScreenPoint(
        x: Double,
        y: Double,
        imageWidth: Int,
        imageHeight: Int,
        displayBounds: CGRect
    ) -> CGPoint {
        let iw = max(1.0, Double(imageWidth))
        let ih = max(1.0, Double(imageHeight))
        let clampedX = max(0.0, min(iw - 1.0, x))
        let clampedY = max(0.0, min(ih - 1.0, y))
        let gx = Double(displayBounds.origin.x) + ((clampedX + 0.5) / iw) * Double(displayBounds.size.width)
        let gy = Double(displayBounds.origin.y) + ((clampedY + 0.5) / ih) * Double(displayBounds.size.height)
        return CGPoint(x: gx, y: gy)
    }

    // MARK: - Click & Hover (with Pre-Click 16×10 TOCTOU Verification)

    func click(
        at screenPoint: CGPoint,
        button: String = "left",
        clicks: Int = 1,
        mode: ExecutionMode = .drive,
        backgroundIdentity: DesktopSafety.ProcessIdentity? = nil,
        backgroundWindowId: CGWindowID? = nil,
        toctouBeforePatch: FrameGate.Patch? = nil,
        displayId: CGDirectDisplayID? = nil,
        allowSensitiveApp: Bool = false,
        expectedApp: String? = nil
    ) -> ActionOutcome {
        // Re-assert the app the model last observed BEFORE the TOCTOU patch
        // comparison and target policy gate, so a screen change caused by
        // re-activation fails safe as the existing TOCTOU_DRIFT error instead
        // of clicking a stale patch in the wrong app.
        let focus = Self.restoreFocusIfDrifted(
            expectedApp: expectedApp,
            mode: mode,
            allowSensitiveApp: allowSensitiveApp,
            explicitTarget: (mode == .background && backgroundIdentity != nil)
        )
        if let denied = focus.blocked {
            return denied
        }
        let front = focus.frontmost ?? NSWorkspace.shared.frontmostApplication
        let checkApp = (mode == .background && backgroundIdentity != nil)
            ? NSRunningApplication(processIdentifier: backgroundIdentity!.pid)
            : front
        if let denied = Self.validateModeAndTarget(
            action: "click",
            mode: mode,
            targetBundleId: checkApp?.bundleIdentifier,
            targetAppName: checkApp?.localizedName,
            allowSensitiveApp: allowSensitiveApp
        ) {
            return denied
        }
        guard AXIsProcessTrusted() else {
            return ActionOutcome(ok: false, note: nil, error: "Accessibility permission required for click", blockedByPolicy: false)
        }
        guard let src = DesktopSafety.makePrivateEventSource() else {
            return ActionOutcome(ok: false, note: nil, error: "Could not allocate private CGEventSource", blockedByPolicy: false)
        }

        // Pre-click 16×10 TOCTOU verification: if pixels around the target shifted
        // between model observation and mouseDown, abort cleanly!
        if let beforePatch = toctouBeforePatch,
           let live = ScreenStreamManager.shared.latestRawImage(for: displayId),
           let afterPatch = FrameGate.capturePatch(in: live.image, normalizedPoint: beforePatch.centerNormalized) {
            if !FrameGate.patchUnchanged(beforePatch, afterPatch) {
                return ActionOutcome(
                    ok: false,
                    note: nil,
                    error: "TOCTOU_DRIFT: pixels at click target changed before mouseDown — re-observe before clicking",
                    blockedByPolicy: false
                )
            }
        }

        let isRight = (button.lowercased() == "right")
        let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
        let cgButton: CGMouseButton = isRight ? .right : .left
        let clickCount = max(1, min(3, clicks))

        // Background mode: verify PID identity and deliver via CGEventPostToPid without moving real cursor!
        if mode == .background, let identity = backgroundIdentity {
            guard identity.isAliveAndSameProcess() else {
                return ActionOutcome(ok: false, note: nil, error: "BACKGROUND_PID_CHANGED: target process exited or PID was reused", blockedByPolicy: false)
            }
            for n in 1...clickCount {
                if isCancelled { return ActionOutcome(ok: false, note: nil, error: "Cancelled", blockedByPolicy: false) }
                if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: screenPoint, mouseButton: cgButton) {
                    down.setIntegerValueField(.mouseEventClickState, value: Int64(n))
                    if let wid = backgroundWindowId {
                        down.setIntegerValueField(Self.fieldWindowUnderMouse, value: Int64(wid))
                        down.setIntegerValueField(Self.fieldWindowCanHandle, value: Int64(wid))
                    }
                    DesktopSafety.tagEvent(down)
                    down.postToPid(identity.pid)
                }
                Thread.sleep(forTimeInterval: 0.018)
                if let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: screenPoint, mouseButton: cgButton) {
                    up.setIntegerValueField(.mouseEventClickState, value: Int64(n))
                    if let wid = backgroundWindowId {
                        up.setIntegerValueField(Self.fieldWindowUnderMouse, value: Int64(wid))
                        up.setIntegerValueField(Self.fieldWindowCanHandle, value: Int64(wid))
                    }
                    DesktopSafety.tagEvent(up)
                    up.postToPid(identity.pid)
                }
                if n < clickCount { Thread.sleep(forTimeInterval: 0.04) }
            }
            return ActionOutcome(ok: true, note: "background click posted to pid \(identity.pid)", error: nil, blockedByPolicy: false)
        }

        // Drive mode: smooth eased cursor glide + HID tap click
        beginDriveInput(mode)
        defer { endDriveInput(mode) }
        glideCursor(to: screenPoint, source: src, durationSec: 0.12)
        if isCancelled { return ActionOutcome(ok: false, note: nil, error: "Cancelled", blockedByPolicy: false) }

        for n in 1...clickCount {
            if isCancelled { return ActionOutcome(ok: false, note: nil, error: "Cancelled", blockedByPolicy: false) }
            if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: screenPoint, mouseButton: cgButton) {
                down.setIntegerValueField(.mouseEventClickState, value: Int64(n))
                DesktopSafety.tagEvent(down)
                trackHeldMouse(cgButton, down: true)
                down.post(tap: .cghidEventTap)
            }
            Thread.sleep(forTimeInterval: 0.02)
            if let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: screenPoint, mouseButton: cgButton) {
                up.setIntegerValueField(.mouseEventClickState, value: Int64(n))
                DesktopSafety.tagEvent(up)
                up.post(tap: .cghidEventTap)
                trackHeldMouse(cgButton, down: false)
            }
            if n < clickCount { Thread.sleep(forTimeInterval: 0.045) }
        }
        return ActionOutcome(ok: true, note: focus.note, error: nil, blockedByPolicy: false)
    }

    func hover(at screenPoint: CGPoint, mode: ExecutionMode = .drive) -> ActionOutcome {
        if mode == .guide {
            return ActionOutcome(ok: false, note: nil, error: "GUIDE_MODE_READONLY: hover blocked in Guide mode", blockedByPolicy: true)
        }
        guard AXIsProcessTrusted(), let src = DesktopSafety.makePrivateEventSource() else {
            return ActionOutcome(ok: false, note: nil, error: "Accessibility permission required", blockedByPolicy: false)
        }
        beginDriveInput(mode)
        defer { endDriveInput(mode) }
        glideCursor(to: screenPoint, source: src, durationSec: 0.12)
        return ActionOutcome(ok: true, note: nil, error: nil, blockedByPolicy: false)
    }

    // MARK: - Finder-Safe Drag & Freehand Drawing Path

    func drag(from start: CGPoint, to end: CGPoint, mode: ExecutionMode = .drive, allowSensitiveApp: Bool = false) -> ActionOutcome {
        let front = NSWorkspace.shared.frontmostApplication
        if let denied = Self.validateModeAndTarget(action: "drag", mode: mode, targetBundleId: front?.bundleIdentifier, targetAppName: front?.localizedName, allowSensitiveApp: allowSensitiveApp) {
            return denied
        }
        guard AXIsProcessTrusted(), let src = DesktopSafety.makePrivateEventSource() else {
            return ActionOutcome(ok: false, note: nil, error: "Accessibility permission required", blockedByPolicy: false)
        }

        beginDriveInput(mode)
        defer { endDriveInput(mode) }

        glideCursor(to: start, source: src, durationSec: 0.10)
        if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left) {
            DesktopSafety.tagEvent(down)
            trackHeldMouse(.left, down: true)
            down.post(tap: .cghidEventTap)
        }
        // Finder requires a brief hold after mouseDown before drag deltas register.
        Thread.sleep(forTimeInterval: 0.12)

        var prev = start
        let steps = 24
        for i in 1...steps {
            if isCancelled { break }
            let t = Double(i) / Double(steps)
            let eased = t * t * (3.0 - 2.0 * t)
            let pt = CGPoint(
                x: start.x + (end.x - start.x) * eased,
                y: start.y + (end.y - start.y) * eased
            )
            postDragPoint(pt, from: prev, source: src)
            prev = pt
            Thread.sleep(forTimeInterval: 0.012)
        }

        // Finder drop-target hover wiggle [+2, -2, 0] before release
        for dx in [2.0, -2.0, 0.0] {
            if isCancelled { break }
            let pt = CGPoint(x: end.x + dx, y: end.y)
            postDragPoint(pt, from: prev, source: src)
            prev = pt
            Thread.sleep(forTimeInterval: 0.018)
        }

        let releasePoint = isCancelled ? start : end
        if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: releasePoint, mouseButton: .left) {
            DesktopSafety.tagEvent(up)
            up.post(tap: .cghidEventTap)
            trackHeldMouse(.left, down: false)
        }
        lastPostedPoint = releasePoint
        return ActionOutcome(ok: !isCancelled, note: nil, error: isCancelled ? "Cancelled" : nil, blockedByPolicy: false)
    }

    /// Freehand multi-point stroke (for drawing apps / canvases), interpolated every ~8pt.
    func drawPath(points: [CGPoint], mode: ExecutionMode = .drive, allowSensitiveApp: Bool = false) -> ActionOutcome {
        let front = NSWorkspace.shared.frontmostApplication
        if let denied = Self.validateModeAndTarget(action: "path", mode: mode, targetBundleId: front?.bundleIdentifier, targetAppName: front?.localizedName, allowSensitiveApp: allowSensitiveApp) {
            return denied
        }
        guard points.count >= 2 else {
            return ActionOutcome(ok: false, note: nil, error: "path requires at least 2 points", blockedByPolicy: false)
        }
        guard AXIsProcessTrusted(), let src = DesktopSafety.makePrivateEventSource() else {
            return ActionOutcome(ok: false, note: nil, error: "Accessibility permission required", blockedByPolicy: false)
        }

        beginDriveInput(mode)
        defer { endDriveInput(mode) }

        let first = points[0]
        glideCursor(to: first, source: src, durationSec: 0.08)
        if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: first, mouseButton: .left) {
            DesktopSafety.tagEvent(down)
            trackHeldMouse(.left, down: true)
            down.post(tap: .cghidEventTap)
        }
        Thread.sleep(forTimeInterval: 0.012)

        var prev = first
        for target in points.dropFirst() {
            if isCancelled { break }
            let dist = hypot(target.x - prev.x, target.y - prev.y)
            let segs = max(1, Int(ceil(dist / 8.0)))
            for s in 1...segs {
                if isCancelled { break }
                let frac = Double(s) / Double(segs)
                let pt = CGPoint(
                    x: prev.x + (target.x - prev.x) * frac,
                    y: prev.y + (target.y - prev.y) * frac
                )
                postDragPoint(pt, from: prev, source: src)
                prev = pt
                Thread.sleep(forTimeInterval: 0.004)
            }
        }

        if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: prev, mouseButton: .left) {
            DesktopSafety.tagEvent(up)
            up.post(tap: .cghidEventTap)
            trackHeldMouse(.left, down: false)
        }
        lastPostedPoint = prev
        return ActionOutcome(ok: !isCancelled, note: nil, error: isCancelled ? "Cancelled" : nil, blockedByPolicy: false)
    }

    // MARK: - Grapheme-Safe Unicode Typing with Per-Chunk AX Verification

    /// Split a string into chunks of ≤20 UTF-16 code units without breaking Swift grapheme clusters.
    static func graphemeSafeChunks(_ text: String, maxUTF16Units: Int = 20) -> [[UniChar]] {
        var result: [[UniChar]] = []
        var current: [UniChar] = []
        for ch in text {
            let units = Array(String(ch).utf16)
            if !current.isEmpty && current.count + units.count > maxUTF16Units {
                result.append(current)
                current = []
            }
            current.append(contentsOf: units)
        }
        if !current.isEmpty {
            result.append(current)
        }
        return result
    }

    func typeText(
        _ text: String,
        mode: ExecutionMode = .drive,
        targetPid: pid_t? = nil,
        allowSensitiveApp: Bool = false,
        expectedApp: String? = nil
    ) -> ActionOutcome {
        let focus = Self.restoreFocusIfDrifted(
            expectedApp: expectedApp,
            mode: mode,
            allowSensitiveApp: allowSensitiveApp,
            explicitTarget: targetPid != nil
        )
        if let denied = focus.blocked {
            return denied
        }
        let front = focus.frontmost ?? NSWorkspace.shared.frontmostApplication
        let pid = targetPid ?? front?.processIdentifier ?? 0
        let appObj = (pid > 0) ? NSRunningApplication(processIdentifier: pid) : front
        if let denied = Self.validateModeAndTarget(action: "type", mode: mode, targetBundleId: appObj?.bundleIdentifier, targetAppName: appObj?.localizedName, allowSensitiveApp: allowSensitiveApp) {
            return denied
        }
        guard AXIsProcessTrusted(), let src = DesktopSafety.makePrivateEventSource() else {
            return ActionOutcome(ok: false, note: nil, error: "Accessibility permission required", blockedByPolicy: false)
        }

        // Snapshot initial focused element and hard-refuse AXSecureTextField.
        let appEl = (pid > 0) ? AXUIElementCreateApplication(pid) : AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(appEl, DesktopSafety.axMessagingTimeoutSec)
        var initialFocusedRef: CFTypeRef?
        _ = AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &initialFocusedRef)
        if let obj = initialFocusedRef, DesktopSafety.isSecureElement(obj as! AXUIElement) {
            return ActionOutcome(ok: false, note: nil, error: "SECURE_FIELD_REFUSED: refusing to type into password field", blockedByPolicy: true)
        }

        let chunks = Self.graphemeSafeChunks(text, maxUTF16Units: 20)
        for units in chunks {
            if isCancelled {
                return ActionOutcome(ok: false, note: nil, error: "Cancelled while typing", blockedByPolicy: false)
            }
            // Re-verify focused element before EVERY chunk to prevent typing into
            // a password dialog or newly popped window mid-string.
            var curRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &curRef) == .success,
               let curObj = curRef {
                let curEl = curObj as! AXUIElement
                if DesktopSafety.isSecureElement(curEl) {
                    return ActionOutcome(ok: false, note: nil, error: "SECURE_FIELD_REFUSED: focus moved to password field while typing", blockedByPolicy: true)
                }
                if let initObj = initialFocusedRef, !CFEqual(initObj, curEl) {
                    return ActionOutcome(ok: false, note: nil, error: "FOCUS_DRIFT: focused field changed while typing", blockedByPolicy: false)
                }
            }

            if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
               let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
                down.flags = []
                up.flags = []
                units.withUnsafeBufferPointer { buf in
                    guard let base = buf.baseAddress else { return }
                    down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
                    up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
                }
                DesktopSafety.tagEvent(down)
                DesktopSafety.tagEvent(up)
                if pid > 0 {
                    down.postToPid(pid)
                    up.postToPid(pid)
                } else {
                    down.post(tap: .cghidEventTap)
                    up.post(tap: .cghidEventTap)
                }
            }
            Thread.sleep(forTimeInterval: 0.01)
        }
        return ActionOutcome(ok: true, note: focus.note, error: nil, blockedByPolicy: false)
    }

    // MARK: - Layout-Aware Key Press & Game Key Hold

    func pressKey(
        key: String,
        modifiers: [String] = [],
        mode: ExecutionMode = .drive,
        targetPid: pid_t? = nil,
        allowSensitiveApp: Bool = false,
        expectedApp: String? = nil
    ) -> ActionOutcome {
        if isCancelled {
            return ActionOutcome(ok: false, note: nil, error: "Cancelled", blockedByPolicy: false)
        }
        let focus = Self.restoreFocusIfDrifted(
            expectedApp: expectedApp,
            mode: mode,
            allowSensitiveApp: allowSensitiveApp,
            explicitTarget: targetPid != nil
        )
        if let denied = focus.blocked {
            return denied
        }
        let front = focus.frontmost ?? NSWorkspace.shared.frontmostApplication
        let pid = targetPid ?? front?.processIdentifier ?? 0
        let appObj = (pid > 0) ? NSRunningApplication(processIdentifier: pid) : front
        if let denied = Self.validateModeAndTarget(action: "key", mode: mode, targetBundleId: appObj?.bundleIdentifier, targetAppName: appObj?.localizedName, allowSensitiveApp: allowSensitiveApp) {
            return denied
        }
        let modSet = Set(modifiers.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
        if DesktopSafety.isBlockedSystemChord(keyName: key, modifiers: modSet) {
            return ActionOutcome(ok: false, note: nil, error: "BLOCKED_SYSTEM_CHORD: macOS session shortcut '\(modifiers.joined(separator: "+"))+\(key)' is blocked", blockedByPolicy: true)
        }
        guard AXIsProcessTrusted(), let src = DesktopSafety.makePrivateEventSource() else {
            return ActionOutcome(ok: false, note: nil, error: "Accessibility permission required", blockedByPolicy: false)
        }
        guard let keyCode = Self.resolveKeyCode(key) else {
            return ActionOutcome(ok: false, note: nil, error: "Unknown key '\(key)'", blockedByPolicy: false)
        }
        let flags = Self.resolveModifiers(modSet)
        if DesktopSafety.isBlockedSystemChord(keyCode: keyCode, flags: flags) {
            return ActionOutcome(ok: false, note: nil, error: "BLOCKED_SYSTEM_CHORD: macOS session shortcut is blocked", blockedByPolicy: true)
        }

        if let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true),
           let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) {
            down.flags = flags
            up.flags = flags
            DesktopSafety.tagEvent(down)
            DesktopSafety.tagEvent(up)
            if mode == .background && pid > 0 {
                down.postToPid(pid)
                Thread.sleep(forTimeInterval: 0.015)
                up.postToPid(pid)
            } else {
                down.post(tap: .cghidEventTap)
                Thread.sleep(forTimeInterval: 0.015)
                up.post(tap: .cghidEventTap)
            }
        }
        return ActionOutcome(ok: true, note: focus.note, error: nil, blockedByPolicy: false)
    }

    /// Hold a key down with 50ms autorepeat up to 5.0 seconds (games / continuous controls).
    func holdKey(
        key: String,
        seconds: Double,
        modifiers: [String] = [],
        mode: ExecutionMode = .drive,
        allowSensitiveApp: Bool = false
    ) -> ActionOutcome {
        let front = NSWorkspace.shared.frontmostApplication
        if let denied = Self.validateModeAndTarget(action: "hold", mode: mode, targetBundleId: front?.bundleIdentifier, targetAppName: front?.localizedName, allowSensitiveApp: allowSensitiveApp) {
            return denied
        }
        let modSet = Set(modifiers.map { $0.lowercased() })
        if DesktopSafety.isBlockedSystemChord(keyName: key, modifiers: modSet) {
            return ActionOutcome(ok: false, note: nil, error: "BLOCKED_SYSTEM_CHORD", blockedByPolicy: true)
        }
        guard AXIsProcessTrusted(), let src = DesktopSafety.makePrivateEventSource(), let keyCode = Self.resolveKeyCode(key) else {
            return ActionOutcome(ok: false, note: nil, error: "Cannot hold key '\(key)'", blockedByPolicy: false)
        }
        beginDriveInput(mode)
        defer { endDriveInput(mode) }

        let flags = Self.resolveModifiers(modSet)
        let boundedSec = max(0.05, min(5.0, seconds))
        let deadline = ProcessInfo.processInfo.systemUptime + boundedSec

        if let initial = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true) {
            initial.flags = flags
            DesktopSafety.tagEvent(initial)
            trackHeldKey(keyCode, down: true)
            initial.post(tap: .cghidEventTap)
        }
        while ProcessInfo.processInfo.systemUptime < deadline && !isCancelled {
            Thread.sleep(forTimeInterval: 0.05)
            if let rep = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true) {
                rep.flags = flags
                rep.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
                DesktopSafety.tagEvent(rep)
                rep.post(tap: .cghidEventTap)
            }
        }
        if let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) {
            up.flags = flags
            DesktopSafety.tagEvent(up)
            up.post(tap: .cghidEventTap)
            trackHeldKey(keyCode, down: false)
        }
        return ActionOutcome(ok: !isCancelled, note: nil, error: isCancelled ? "Cancelled" : nil, blockedByPolicy: false)
    }

    // MARK: - Scroll, Smart Open, and AX Window Layout

    func scroll(
        direction: String,
        amount: Int,
        at screenPoint: CGPoint? = nil,
        mode: ExecutionMode = .drive
    ) -> ActionOutcome {
        if mode == .guide {
            return ActionOutcome(ok: false, note: nil, error: "GUIDE_MODE_READONLY: scroll blocked in Guide mode", blockedByPolicy: true)
        }
        guard AXIsProcessTrusted(), let src = DesktopSafety.makePrivateEventSource() else {
            return ActionOutcome(ok: false, note: nil, error: "Accessibility permission required", blockedByPolicy: false)
        }
        if let pt = screenPoint {
            glideCursor(to: pt, source: src, durationSec: 0.06)
        }
        let ticks = max(1, min(40, amount))
        let sign: Int32 = (direction.lowercased() == "up") ? 1 : -1
        let stepDelta: Int32 = sign * 3
        let count = max(1, ticks / 2)
        for _ in 0..<count {
            if isCancelled { break }
            if let ev = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 1, wheel1: stepDelta, wheel2: 0, wheel3: 0) {
                DesktopSafety.tagEvent(ev)
                ev.post(tap: .cghidEventTap)
            }
            Thread.sleep(forTimeInterval: 0.015)
        }
        return ActionOutcome(ok: true, note: nil, error: nil, blockedByPolicy: false)
    }

    func openTarget(_ target: String, mode: ExecutionMode = .drive) -> ActionOutcome {
        if isCancelled {
            return ActionOutcome(ok: false, note: nil, error: "Cancelled", blockedByPolicy: false)
        }
        if mode == .guide {
            return ActionOutcome(ok: false, note: nil, error: "GUIDE_MODE_READONLY: open blocked in Guide mode", blockedByPolicy: true)
        }
        let trimmed = target.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ActionOutcome(ok: false, note: nil, error: "open requires a target app name or URL", blockedByPolicy: false)
        }

        // URL target (http / https / mailto only)
        if let url = URL(string: trimmed),
           let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https" || scheme == "mailto" {
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = (mode == .drive)
            // If the frontmost app is already a browser capable of opening this URL, open in it.
            if (scheme == "http" || scheme == "https"),
               let frontUrl = NSWorkspace.shared.frontmostApplication?.bundleURL,
               NSWorkspace.shared.urlsForApplications(toOpen: url).contains(frontUrl) {
                NSWorkspace.shared.open([url], withApplicationAt: frontUrl, configuration: cfg, completionHandler: nil)
            } else {
                NSWorkspace.shared.open(url, configuration: cfg, completionHandler: nil)
            }
            return ActionOutcome(ok: true, note: nil, error: nil, blockedByPolicy: false)
        }

        // Application name target (check sensitive denylist first!)
        if DesktopSafety.isSensitiveApp(bundleIdentifier: nil, appName: trimmed) {
            return ActionOutcome(ok: false, note: nil, error: "SENSITIVE_APP_BLOCKED: refusing to launch protected app '\(trimmed)'", blockedByPolicy: true)
        }

        // 1. Check already-running regular apps first (handles fuzzy spoken names like
        //    "anti-gravity" -> "Antigravity" and brings hidden/minimized windows forward!).
        let normTarget = Self.normalizedAppKey(trimmed)
        let runningApps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
        if let running = Self.bestMatchingRunningApp(query: trimmed, normQuery: normTarget, in: runningApps) {
            let resolvedName = running.localizedName ?? trimmed
            if DesktopSafety.isSensitiveApp(bundleIdentifier: running.bundleIdentifier, appName: resolvedName) {
                return ActionOutcome(ok: false, note: nil, error: "SENSITIVE_APP_BLOCKED: refusing to activate protected app '\(resolvedName)'", blockedByPolicy: true)
            }
            if mode == .drive {
                if let bundleURL = running.bundleURL {
                    let cfg = NSWorkspace.OpenConfiguration()
                    cfg.activates = true
                    NSWorkspace.shared.openApplication(at: bundleURL, configuration: cfg, completionHandler: nil)
                }
                running.activate(options: [.activateIgnoringOtherApps])
            }
            return ActionOutcome(ok: true, note: "Opened \(resolvedName)", error: nil, blockedByPolicy: false)
        }

        // 2. Search installed .app bundles (exact first, then fuzzy normalized key match)
        let searchDirs = [
            "/Applications",
            "/System/Applications",
            "/System/Applications/Utilities",
            NSHomeDirectory() + "/Applications",
        ]
        let candidateName = trimmed.hasSuffix(".app") ? trimmed : "\(trimmed).app"
        for dir in searchDirs {
            let path = "\(dir)/\(candidateName)"
            if FileManager.default.fileExists(atPath: path) {
                let appUrl = URL(fileURLWithPath: path)
                let resolvedName = appUrl.deletingPathExtension().lastPathComponent
                let cfg = NSWorkspace.OpenConfiguration()
                cfg.activates = (mode == .drive)
                NSWorkspace.shared.openApplication(at: appUrl, configuration: cfg, completionHandler: nil)
                return ActionOutcome(ok: true, note: "Opened \(resolvedName)", error: nil, blockedByPolicy: false)
            }
        }

        // Fuzzy bundle match across Applications directories (e.g. "anti-gravity" -> "Antigravity.app")
        if !normTarget.isEmpty {
            var fuzzyMatch: (url: URL, name: String, score: Int)? = nil
            for dir in searchDirs {
                guard let entries = try? FileManager.default.contentsOfDirectory(atPath: dir) else { continue }
                for entry in entries where entry.hasSuffix(".app") {
                    let base = String(entry.dropLast(4))
                    let score = Self.appMatchScore(queryKey: normTarget, candidateKey: Self.normalizedAppKey(base))
                    guard score > 0 else { continue }
                    if fuzzyMatch == nil || score > fuzzyMatch!.score {
                        fuzzyMatch = (URL(fileURLWithPath: "\(dir)/\(entry)"), base, score)
                    }
                }
            }
            if let hit = fuzzyMatch {
                if DesktopSafety.isSensitiveApp(bundleIdentifier: nil, appName: hit.name) {
                    return ActionOutcome(ok: false, note: nil, error: "SENSITIVE_APP_BLOCKED: refusing to launch protected app '\(hit.name)'", blockedByPolicy: true)
                }
                let cfg = NSWorkspace.OpenConfiguration()
                cfg.activates = (mode == .drive)
                NSWorkspace.shared.openApplication(at: hit.url, configuration: cfg, completionHandler: nil)
                return ActionOutcome(ok: true, note: "Opened \(hit.name)", error: nil, blockedByPolicy: false)
            }
        }

        // 3. Fallback via NSWorkspace bundle lookup
        if let appUrl = NSWorkspace.shared.urlForApplication(withBundleIdentifier: trimmed) {
            let resolvedName = appUrl.deletingPathExtension().lastPathComponent
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = (mode == .drive)
            NSWorkspace.shared.openApplication(at: appUrl, configuration: cfg, completionHandler: nil)
            return ActionOutcome(ok: true, note: "Opened \(resolvedName)", error: nil, blockedByPolicy: false)
        }
        return ActionOutcome(ok: false, note: nil, error: "Application '\(trimmed)' not found", blockedByPolicy: false)
    }

    /// Normalize spoken or written app names for resilient fuzzy matching:
    /// strips `.app`, whitespace, hyphens, underscores, and common spoken noise ("app").
    static func normalizedAppKey(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s.hasSuffix(".app") { s = String(s.dropLast(4)) }
        if s.hasSuffix(" app") { s = String(s.dropLast(4)) }
        if s.hasPrefix("the ") { s = String(s.dropFirst(4)) }
        let scalars = s.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }
        return String(String.UnicodeScalarView(scalars))
    }

    /// Pure app-name fuzzy scorer (0 = no match, 100 = exact, 80 = alias/suffix, 60 = prefix/contains).
    static func appMatchScore(queryKey: String, candidateKey: String) -> Int {
        guard !queryKey.isEmpty, !candidateKey.isEmpty else { return 0 }
        if queryKey == candidateKey { return 100 }
        let aliases: [String: String] = [
            "chrome": "googlechrome",
            "vscode": "visualstudiocode",
            "code": "visualstudiocode",
            "settings": "systemsettings",
            "prefs": "systemsettings",
            "iterm": "iterm2",
            "word": "microsoftword",
            "excel": "microsoftexcel",
            "powerpoint": "microsoftpowerpoint",
            "outlook": "microsoftoutlook",
            "teams": "microsoftteams",
        ]
        if let mapped = aliases[queryKey], mapped == candidateKey { return 95 }
        if queryKey.count >= 4 && (candidateKey.hasPrefix(queryKey) || candidateKey.hasSuffix(queryKey)) {
            return 75
        }
        if queryKey.count >= 5 && candidateKey.contains(queryKey) {
            return 60
        }
        return 0
    }

    private static func bestMatchingRunningApp(
        query: String,
        normQuery: String,
        in apps: [NSRunningApplication]
    ) -> NSRunningApplication? {
        var best: (app: NSRunningApplication, score: Int)? = nil
        for app in apps {
            guard let name = app.localizedName, !name.isEmpty else { continue }
            let score = appMatchScore(queryKey: normQuery, candidateKey: normalizedAppKey(name))
            guard score > 0 else { continue }
            if best == nil || score > best!.score {
                best = (app, score)
            }
        }
        return best?.app
    }

    /// Drive-mode focus re-assertion before posting synthetic input: when the
    /// frontmost app is no longer the app the model last observed, re-activate
    /// the best-matching running regular app so the next click/type/key lands
    /// on the intended app instead of whatever stole focus. Never guesses: no
    /// matching running app leaves focus untouched; a protected target is
    /// refused with SENSITIVE_APP_BLOCKED before anything is activated.
    private static func restoreFocusIfDrifted(
        expectedApp: String?,
        mode: ExecutionMode,
        allowSensitiveApp: Bool,
        explicitTarget: Bool
    ) -> (blocked: ActionOutcome?, frontmost: NSRunningApplication?, note: String?) {
        let currentFront = NSWorkspace.shared.frontmostApplication
        guard mode == .drive,
              !explicitTarget,
              let expected = expectedApp?.trimmingCharacters(in: .whitespacesAndNewlines),
              !expected.isEmpty,
              Self.needsFocusRestore(expectedApp: expected, frontmostApp: currentFront?.localizedName) else {
            return (blocked: nil, frontmost: currentFront, note: nil)
        }
        let runningApps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
        guard let target = Self.bestMatchingRunningApp(
            query: expected,
            normQuery: Self.normalizedAppKey(expected),
            in: runningApps
        ) else {
            return (blocked: nil, frontmost: currentFront, note: nil)
        }
        let resolvedName = target.localizedName ?? expected
        if !allowSensitiveApp && DesktopSafety.isSensitiveApp(bundleIdentifier: target.bundleIdentifier, appName: resolvedName) {
            return (
                blocked: ActionOutcome(
                    ok: false,
                    note: nil,
                    error: "SENSITIVE_APP_BLOCKED: refusing to activate protected app '\(resolvedName)'",
                    blockedByPolicy: true
                ),
                frontmost: currentFront,
                note: nil
            )
        }
        _ = target.activate(options: [.activateIgnoringOtherApps])
        let restoredFront = NSWorkspace.shared.frontmostApplication ?? target
        return (blocked: nil, frontmost: restoredFront, note: "restored focus to \(resolvedName)")
    }

    func placeWindow(
        appName: String?,
        rect: CGRect,
        mode: ExecutionMode = .drive,
        allowSensitiveApp: Bool = false
    ) -> ActionOutcome {
        let targetApp: NSRunningApplication?
        if let name = appName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            let lower = name.lowercased()
            targetApp = NSWorkspace.shared.runningApplications.first { app in
                (app.localizedName?.lowercased() == lower) || (app.localizedName?.lowercased().contains(lower) == true)
            }
        } else {
            targetApp = NSWorkspace.shared.frontmostApplication
        }
        guard let app = targetApp else {
            return ActionOutcome(ok: false, note: nil, error: "Target window app not running", blockedByPolicy: false)
        }
        if let denied = Self.validateModeAndTarget(action: "window", mode: mode, targetBundleId: app.bundleIdentifier, targetAppName: app.localizedName, allowSensitiveApp: allowSensitiveApp) {
            return denied
        }
        let res = AccessibilityEngine.shared.placeWindow(pid: app.processIdentifier, frame: rect)
        return ActionOutcome(ok: res.ok, note: res.note, error: res.error, blockedByPolicy: false)
    }

    // MARK: - Pointer Motion & Key Mapping Helpers

    private func glideCursor(to end: CGPoint, source: CGEventSource, durationSec: Double) {
        let start = CGEvent(source: nil)?.location ?? lastPostedPoint
        let dist = hypot(end.x - start.x, end.y - start.y)
        let steps = dist < 8.0 ? 1 : max(3, min(14, Int(round(durationSec / 0.012))))
        for i in 1...steps {
            if isCancelled { break }
            let t = Double(i) / Double(steps)
            let eased = t * t * (3.0 - 2.0 * t)
            let pt = CGPoint(
                x: start.x + (end.x - start.x) * eased,
                y: start.y + (end.y - start.y) * eased
            )
            if let mv = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
                DesktopSafety.tagEvent(mv)
                mv.post(tap: .cghidEventTap)
            }
            lastPostedPoint = pt
            if steps > 1 { Thread.sleep(forTimeInterval: durationSec / Double(steps)) }
        }
    }

    private func postDragPoint(_ pt: CGPoint, from prev: CGPoint, source: CGEventSource) {
        if let drag = CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left) {
            drag.setIntegerValueField(.mouseEventDeltaX, value: Int64(round(pt.x - prev.x)))
            drag.setIntegerValueField(.mouseEventDeltaY, value: Int64(round(pt.y - prev.y)))
            DesktopSafety.tagEvent(drag)
            drag.post(tap: .cghidEventTap)
        }
        lastPostedPoint = pt
    }

    static func resolveModifiers(_ mods: Set<String>) -> CGEventFlags {
        var flags: CGEventFlags = []
        if mods.contains("cmd") || mods.contains("command") || mods.contains("meta") { flags.insert(.maskCommand) }
        if mods.contains("shift") { flags.insert(.maskShift) }
        if mods.contains("opt") || mods.contains("option") || mods.contains("alt") { flags.insert(.maskAlternate) }
        if mods.contains("ctrl") || mods.contains("control") { flags.insert(.maskControl) }
        return flags
    }

    static func resolveKeyCode(_ rawKey: String) -> CGKeyCode? {
        let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch key {
        case "return", "enter": return 36
        case "tab": return 48
        case "space", " ": return 49
        case "delete", "backspace": return 51
        case "forwarddelete", "del": return 117
        case "escape", "esc": return 53
        case "left", "arrowleft": return 123
        case "right", "arrowright": return 124
        case "down", "arrowdown": return 125
        case "up", "arrowup": return 126
        case "home": return 115
        case "end": return 119
        case "pageup": return 116
        case "pagedown": return 121
        case "f1": return 122
        case "f2": return 120
        case "f3": return 99
        case "f4": return 118
        case "f5": return 96
        case "f6": return 97
        case "f7": return 98
        case "f8": return 100
        case "f9": return 101
        case "f10": return 109
        case "f11": return 103
        case "f12": return 111
        default:
            if key.count == 1, let ch = key.first {
                return KeyboardLayoutResolver.shared.keyCode(forCharacter: ch)
            }
            return nil
        }
    }
}
