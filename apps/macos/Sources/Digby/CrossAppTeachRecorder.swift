import ApplicationServices
import Cocoa
import Combine
import CoreGraphics
import Foundation

// ── Cross-App Native macOS "Teach Digby" Workflow Recorder ───────────────────
// Extends Digby's Teach-by-Demo beyond browser tabs to record repeatable
// multi-app macOS workflows via a read-only `.listenOnly` CGEventTap + AX hit
// testing:
//   - Records clicked AX elements (appName, bundleId, role, scrubbed title,
//     normalized window coordinates) and app switches
//   - STRICT ZERO-LEAK PRIVACY:
//     * Drops ALL events inside sensitive apps (1Password, Keychain, Bitwarden,
//       banking/auth bundles in DesktopSafety.sensitiveBundleIDs)
//     * Drops ALL keystrokes & values inside AXSecureTextField / password fields
//     * Scrubs every title/label through AccessibilityEngine.cleanName(_:)
//   - Compiles recorded steps into parameterized reusable workflow templates
//     (`wait_for`, `click`, `expect`, `{{param}}`) compatible with Digby's
//     `demo-compiler.ts` → `SKILL.md` pipeline.

struct CrossAppDemoStep: Equatable {
    let index: Int
    let action: String      // "click" | "open_app" | "key"
    let appName: String
    let bundleId: String
    let role: String
    let label: String       // scrubbed via AccessibilityEngine.cleanName
    let x: Double?          // normalized [0..1] or nil
    let y: Double?
    let key: String?
    let timestampMs: Int64

    func toJSON() -> [String: Any] {
        var obj: [String: Any] = [
            "index": index,
            "action": action,
            "appName": appName,
            "bundleId": bundleId,
            "role": role,
            "label": label,
            "timestampMs": timestampMs,
        ]
        if let x = x { obj["x"] = x }
        if let y = y { obj["y"] = y }
        if let key = key { obj["key"] = key }
        return obj
    }
}

struct CompiledWorkflowStep: Codable, Equatable {
    let verb: String        // "open" | "wait_for" | "click" | "key" | "expect"
    let app: String
    let target: String
    let parameterHint: String?

    func toJSON() -> [String: Any] {
        var obj: [String: Any] = [
            "verb": verb,
            "app": app,
            "target": target,
        ]
        if let hint = parameterHint { obj["parameterHint"] = hint }
        return obj
    }
}

struct SavedCrossAppWorkflow: Codable, Identifiable, Equatable {
    let id: UUID
    var name: String
    let createdAt: Date
    var steps: [CompiledWorkflowStep]

    /// Extract unique `{{param}}` placeholder names referenced across workflow steps.
    var parameterNames: [String] {
        var seen: [String] = []
        let regex = try? NSRegularExpression(pattern: #"\{\{([a-zA-Z0-9_]+)\}\}"#)
        for step in steps {
            let candidates = [step.target, step.parameterHint ?? ""]
            for text in candidates where !text.isEmpty {
                let range = NSRange(text.startIndex..., in: text)
                regex?.enumerateMatches(in: text, range: range) { match, _, _ in
                    guard let m = match, m.numberOfRanges >= 2,
                          let r = Range(m.range(at: 1), in: text) else { return }
                    let key = String(text[r])
                    if !seen.contains(key) { seen.append(key) }
                }
            }
        }
        return seen
    }
}

/// Pure parameter substitution & safe replay runner for saved Cross-App Teach Digby workflows.
enum CrossAppWorkflowRunner {
    static func resolveParameters(
        steps: [CompiledWorkflowStep],
        values: [String: String]
    ) -> [CompiledWorkflowStep] {
        func apply(_ raw: String) -> String {
            var out = raw
            for (k, v) in values {
                out = out.replacingOccurrences(of: "{{\(k)}}", with: v)
            }
            return out
        }
        return steps.map { step in
            CompiledWorkflowStep(
                verb: step.verb,
                app: step.app,
                target: apply(step.target),
                parameterHint: step.parameterHint.map(apply)
            )
        }
    }

    /// Sleep in bounded slices so Double-Esc / stop interrupts abort replay promptly.
    private static func sleepUnlessCancelled(_ duration: TimeInterval) -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + duration
        while ProcessInfo.processInfo.systemUptime < deadline {
            if DesktopActuator.shared.isCancelled { return false }
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            Thread.sleep(forTimeInterval: min(0.05, max(0, remaining)))
        }
        return !DesktopActuator.shared.isCancelled
    }

    /// True when `frontmost` names the expected app (tolerant of `.app` suffix,
    /// case/punctuation, and the DesktopActuator alias table).
    private static func appMatches(_ expected: String, _ frontmost: String) -> Bool {
        let want = DesktopActuator.normalizedAppKey(expected)
        let got = DesktopActuator.normalizedAppKey(frontmost)
        if want.isEmpty || got.isEmpty { return false }
        if want == got { return true }
        return DesktopActuator.appMatchScore(queryKey: want, candidateKey: got) > 0
            || DesktopActuator.appMatchScore(queryKey: got, candidateKey: want) > 0
    }

    /// Bounded, cancel-aware wait until `app` is the frontmost application, so a
    /// replay step never clicks or types into whatever app happened to be in front.
    private static func waitForFrontmost(app: String, timeout: TimeInterval = 2.0) -> Bool {
        let want = DesktopActuator.normalizedAppKey(app)
        guard !want.isEmpty else { return true }
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        while true {
            if DesktopActuator.shared.isCancelled { return false }
            if let front = NSWorkspace.shared.frontmostApplication?.localizedName,
               appMatches(app, front) {
                return true
            }
            if ProcessInfo.processInfo.systemUptime >= deadline { return false }
            Thread.sleep(forTimeInterval: 0.05)
        }
    }

    /// Execute a compiled workflow natively on macOS, skipping any step targeting
    /// a sensitive app and respecting DesktopActuator cancel/Esc×2 interrupts.
    static func replay(
        workflow: SavedCrossAppWorkflow,
        parameters: [String: String] = [:],
        onProgress: ((String) -> Void)? = nil,
        completion: ((Bool, String) -> Void)? = nil
    ) {
        let resolved = resolveParameters(steps: workflow.steps, values: parameters)
        DispatchQueue.global(qos: .userInitiated).async {
            DesktopActuator.shared.resetCancel()
            for (idx, step) in resolved.enumerated() {
                if DesktopActuator.shared.isCancelled {
                    DispatchQueue.main.async {
                        completion?(false, "Cancelled '\(workflow.name)' before step \(idx + 1)/\(resolved.count)")
                    }
                    return
                }
                if DesktopSafety.isSensitiveApp(bundleIdentifier: nil, appName: step.app) {
                    DispatchQueue.main.async {
                        completion?(false, "Blocked: '\(step.app)' is a protected sensitive app.")
                    }
                    return
                }
                DispatchQueue.main.async {
                    onProgress?("Step \(idx + 1)/\(resolved.count): \(step.verb) \(step.target)")
                }
                switch step.verb {
                case "open":
                    let outcome = DesktopActuator.shared.openTarget(step.target, mode: .drive)
                    if !outcome.ok {
                        let cancelled = DesktopActuator.shared.isCancelled
                        let detail = cancelled
                            ? "Cancelled '\(workflow.name)' at step \(idx + 1)/\(resolved.count)"
                            : "Failed opening '\(step.target)' for '\(workflow.name)' at step \(idx + 1)/\(resolved.count): \(outcome.error ?? outcome.note ?? "open failed")"
                        DispatchQueue.main.async { completion?(false, detail) }
                        return
                    }
                    if !sleepUnlessCancelled(0.45) {
                        DispatchQueue.main.async {
                            completion?(false, "Cancelled '\(workflow.name)' after step \(idx + 1)/\(resolved.count)")
                        }
                        return
                    }
                case "wait_for":
                    if !sleepUnlessCancelled(0.25) {
                        DispatchQueue.main.async {
                            completion?(false, "Cancelled '\(workflow.name)' at step \(idx + 1)/\(resolved.count)")
                        }
                        return
                    }
                case "click":
                    if !waitForFrontmost(app: step.app) {
                        let cancelled = DesktopActuator.shared.isCancelled
                        let detail = cancelled
                            ? "Cancelled '\(workflow.name)' at step \(idx + 1)/\(resolved.count)"
                            : "Blocked '\(workflow.name)' at step \(idx + 1)/\(resolved.count): '\(step.app)' did not become the frontmost app"
                        DispatchQueue.main.async { completion?(false, detail) }
                        return
                    }
                    let clicked = InstantCommandRouter.shared.tryExecute("click \(step.target)")
                    if !clicked {
                        DispatchQueue.main.async {
                            completion?(false, "Failed '\(workflow.name)' at step \(idx + 1)/\(resolved.count): click '\(step.target)' was not handled")
                        }
                        return
                    }
                    if let hint = step.parameterHint, !hint.isEmpty, !hint.contains("{{") {
                        if !sleepUnlessCancelled(0.15) {
                            DispatchQueue.main.async {
                                completion?(false, "Cancelled '\(workflow.name)' at step \(idx + 1)/\(resolved.count)")
                            }
                            return
                        }
                        let typeOutcome = DesktopActuator.shared.typeText(hint, mode: .drive)
                        if !typeOutcome.ok && DesktopActuator.shared.isCancelled {
                            DispatchQueue.main.async {
                                completion?(false, "Cancelled '\(workflow.name)' at step \(idx + 1)/\(resolved.count)")
                            }
                            return
                        }
                    }
                    if !sleepUnlessCancelled(0.20) {
                        DispatchQueue.main.async {
                            completion?(false, "Cancelled '\(workflow.name)' after step \(idx + 1)/\(resolved.count)")
                        }
                        return
                    }
                case "key":
                    if !waitForFrontmost(app: step.app) {
                        let cancelled = DesktopActuator.shared.isCancelled
                        let detail = cancelled
                            ? "Cancelled '\(workflow.name)' at step \(idx + 1)/\(resolved.count)"
                            : "Blocked '\(workflow.name)' at step \(idx + 1)/\(resolved.count): '\(step.app)' did not become the frontmost app"
                        DispatchQueue.main.async { completion?(false, detail) }
                        return
                    }
                    let parts = step.target.lowercased().split(separator: "+").map(String.init)
                    if let last = parts.last {
                        let mods = Array(parts.dropLast())
                        let keyOutcome = DesktopActuator.shared.pressKey(key: last, modifiers: mods, mode: .drive)
                        if !keyOutcome.ok && DesktopActuator.shared.isCancelled {
                            DispatchQueue.main.async {
                                completion?(false, "Cancelled '\(workflow.name)' at step \(idx + 1)/\(resolved.count)")
                            }
                            return
                        }
                    }
                    if !sleepUnlessCancelled(0.15) {
                        DispatchQueue.main.async {
                            completion?(false, "Cancelled '\(workflow.name)' after step \(idx + 1)/\(resolved.count)")
                        }
                        return
                    }
                default:
                    break
                }
            }
            DispatchQueue.main.async {
                completion?(true, "Completed '\(workflow.name)' (\(resolved.count) steps)")
            }
        }
    }
}

/// Persistent local store for recorded Cross-App Teach Digby workflows.
final class CrossAppWorkflowStore: ObservableObject {
    static let shared = CrossAppWorkflowStore()

    @Published private(set) var workflows: [SavedCrossAppWorkflow] = []
    private let fileURL: URL

    private init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        let dir = appSupport.appendingPathComponent("Digby", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.fileURL = dir.appendingPathComponent("cross-app-workflows.json")
        load()
    }

    func save(name: String, steps: [CompiledWorkflowStep]) -> SavedCrossAppWorkflow {
        let wf = SavedCrossAppWorkflow(
            id: UUID(),
            name: name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Recorded Workflow" : name,
            createdAt: Date(),
            steps: steps
        )
        workflows.insert(wf, at: 0)
        persist()
        return wf
    }

    func delete(id: UUID) {
        workflows.removeAll { $0.id == id }
        persist()
    }

    private func load() {
        guard let data = try? Data(contentsOf: fileURL),
              let decoded = try? JSONDecoder().decode([SavedCrossAppWorkflow].self, from: data)
        else { return }
        workflows = decoded
    }

    private func persist() {
        guard let data = try? JSONEncoder().encode(workflows) else { return }
        try? data.write(to: fileURL, options: .atomic)
    }
}

final class CrossAppTeachRecorder {
    static let shared = CrossAppTeachRecorder()

    var onStepRecorded: ((CrossAppDemoStep) -> Void)?

    private let lock = NSLock()
    private(set) var isRecording = false
    private var steps: [CrossAppDemoStep] = []
    private var lastAppBundleId: String?
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private let maxSteps = 80

    private init() {}

    /// Pure privacy filter & secret scrubber for any raw captured macOS step.
    /// Returns `nil` when the step MUST be dropped (sensitive app, secure password
    /// field, or synthetic Digby event).
    static func sanitizeStep(
        index: Int,
        action: String,
        appName: String,
        bundleId: String,
        role: String,
        rawLabel: String,
        isSecureField: Bool,
        x: Double?,
        y: Double?,
        key: String?,
        timestampMs: Int64
    ) -> CrossAppDemoStep? {
        if DesktopSafety.isSensitiveApp(bundleIdentifier: bundleId, appName: appName) {
            return nil
        }
        let lowerRole = role.lowercased()
        if isSecureField || lowerRole.contains("secure") || lowerRole.contains("password") {
            return nil
        }
        // Never record plain-text password keystrokes; only non-character shortcut chords.
        if action == "key" {
            guard let k = key, !k.isEmpty else { return nil }
            let lowerKey = k.lowercased()
            let isChord = lowerKey.contains("cmd+") || lowerKey.contains("ctrl+") || lowerKey.contains("opt+")
                || ["return", "enter", "escape", "tab"].contains(lowerKey)
            guard isChord else { return nil }
        }
        let scrubbedLabel = AccessibilityEngine.cleanName(rawLabel) ?? ""
        let scrubbedApp = AccessibilityEngine.cleanName(appName) ?? ""
        return CrossAppDemoStep(
            index: index,
            action: action,
            appName: scrubbedApp.isEmpty ? "Unknown App" : scrubbedApp,
            bundleId: bundleId,
            role: role,
            label: scrubbedLabel,
            x: x,
            y: y,
            key: key,
            timestampMs: timestampMs
        )
    }

    /// Compile raw recorded steps into a parameterized reusable workflow sequence
    /// (`open` → `wait_for` → `click` / `key` → `expect`) ready for `demo-compiler.ts`.
    static func compileWorkflowTemplate(steps: [CrossAppDemoStep]) -> [CompiledWorkflowStep] {
        var out: [CompiledWorkflowStep] = []
        var activeApp = ""
        for step in steps {
            if step.appName != activeApp && !step.appName.isEmpty {
                activeApp = step.appName
                out.append(CompiledWorkflowStep(
                    verb: "open",
                    app: step.appName,
                    target: step.appName,
                    parameterHint: nil
                ))
            }
            switch step.action {
            case "click":
                let targetDesc = step.label.isEmpty ? step.role : step.label
                if !targetDesc.isEmpty {
                    out.append(CompiledWorkflowStep(
                        verb: "wait_for",
                        app: step.appName,
                        target: targetDesc,
                        parameterHint: nil
                    ))
                    let hint: String? = (step.role == "AXTextField" || step.role == "AXTextArea" || step.role == "AXSearchField")
                        ? "{{input_value}}"
                        : nil
                    out.append(CompiledWorkflowStep(
                        verb: "click",
                        app: step.appName,
                        target: targetDesc,
                        parameterHint: hint
                    ))
                }
            case "key":
                if let k = step.key, !k.isEmpty {
                    out.append(CompiledWorkflowStep(
                        verb: "key",
                        app: step.appName,
                        target: k,
                        parameterHint: nil
                    ))
                }
            default:
                break
            }
        }
        if let last = steps.last {
            out.append(CompiledWorkflowStep(
                verb: "expect",
                app: last.appName,
                target: last.label.isEmpty ? "\(last.appName) updated" : last.label,
                parameterHint: nil
            ))
        }
        return out
    }

    @discardableResult
    func start() -> Bool {
        lock.lock()
        if isRecording {
            lock.unlock()
            return true
        }
        steps.removeAll(keepingCapacity: true)
        lastAppBundleId = nil
        isRecording = true
        lock.unlock()

        let mask: CGEventMask = (1 << CGEventType.leftMouseDown.rawValue)
            | (1 << CGEventType.keyDown.rawValue)
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        guard let eventTap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .tailAppendEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: { _, type, event, userInfo in
                guard let userInfo = userInfo else { return Unmanaged.passUnretained(event) }
                let recorder = Unmanaged<CrossAppTeachRecorder>.fromOpaque(userInfo).takeUnretainedValue()
                recorder.handleTapEvent(type: type, event: event)
                return Unmanaged.passUnretained(event)
            },
            userInfo: refcon
        ) else {
            lock.lock()
            isRecording = false
            lock.unlock()
            return false
        }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, eventTap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: eventTap, enable: true)

        lock.lock()
        self.tap = eventTap
        self.runLoopSource = source
        lock.unlock()
        return true
    }

    func stop() -> (steps: [CrossAppDemoStep], workflow: [CompiledWorkflowStep]) {
        lock.lock()
        isRecording = false
        let captured = steps
        let t = tap
        let src = runLoopSource
        tap = nil
        runLoopSource = nil
        lock.unlock()

        if let t = t {
            CGEvent.tapEnable(tap: t, enable: false)
        }
        if let src = src {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), src, .commonModes)
        }
        return (captured, Self.compileWorkflowTemplate(steps: captured))
    }

    private func handleTapEvent(type: CGEventType, event: CGEvent) {
        // Ignore Digby's own synthetic events so Teach Digby only captures the human!
        if DesktopSafety.isDigbySyntheticEvent(event) { return }
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let t = tap { CGEvent.tapEnable(tap: t, enable: true) }
            return
        }

        let front = NSWorkspace.shared.frontmostApplication
        let bundleId = front?.bundleIdentifier ?? ""
        let appName = front?.localizedName ?? ""
        // Never record clicks inside Digby itself or sensitive apps.
        if bundleId == Bundle.main.bundleIdentifier || DesktopSafety.isSensitiveApp(bundleIdentifier: bundleId, appName: appName) {
            return
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        if type == .leftMouseDown {
            let loc = event.location
            let hit = hitTestAX(at: loc)
            lock.lock()
            guard isRecording, steps.count < maxSteps else {
                lock.unlock()
                return
            }
            let nextIdx = steps.count + 1
            lock.unlock()

            let screenBounds = NSScreen.main?.frame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
            let nx = Double(loc.x / max(1, screenBounds.width))
            let ny = Double(loc.y / max(1, screenBounds.height))

            guard let step = Self.sanitizeStep(
                index: nextIdx,
                action: "click",
                appName: appName,
                bundleId: bundleId,
                role: hit.role,
                rawLabel: hit.label,
                isSecureField: hit.isSecure,
                x: nx,
                y: ny,
                key: nil,
                timestampMs: nowMs
            ) else { return }

            lock.lock()
            steps.append(step)
            lastAppBundleId = bundleId
            lock.unlock()
            DispatchQueue.main.async { [weak self] in
                self?.onStepRecorded?(step)
            }
        } else if type == .keyDown {
            // Only record safe shortcut chords (never raw typing in case user types secrets).
            let flags = event.flags
            let hasMod = flags.contains(.maskCommand) || flags.contains(.maskControl) || flags.contains(.maskAlternate)
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            var chordParts: [String] = []
            if flags.contains(.maskCommand) { chordParts.append("cmd") }
            if flags.contains(.maskControl) { chordParts.append("ctrl") }
            if flags.contains(.maskAlternate) { chordParts.append("opt") }
            if flags.contains(.maskShift) { chordParts.append("shift") }

            let keyName: String?
            switch keyCode {
            case 36, 76: keyName = "return"
            case 53: keyName = "escape"
            case 48: keyName = "tab"
            default:
                if hasMod {
                    var length = 0
                    var chars = [UniChar](repeating: 0, count: 4)
                    event.keyboardGetUnicodeString(maxStringLength: 4, actualStringLength: &length, unicodeString: &chars)
                    if length > 0 {
                        keyName = String(utf16CodeUnits: chars, count: length).lowercased()
                    } else {
                        keyName = nil
                    }
                } else {
                    keyName = nil
                }
            }
            guard let k = keyName, !k.isEmpty else { return }
            let fullChord = chordParts.isEmpty ? k : (chordParts + [k]).joined(separator: "+")

            lock.lock()
            guard isRecording, steps.count < maxSteps else {
                lock.unlock()
                return
            }
            let nextIdx = steps.count + 1
            lock.unlock()

            guard let step = Self.sanitizeStep(
                index: nextIdx,
                action: "key",
                appName: appName,
                bundleId: bundleId,
                role: "AXWindow",
                rawLabel: "",
                isSecureField: Self.isFocusedElementSecure(),
                x: nil,
                y: nil,
                key: fullChord,
                timestampMs: nowMs
            ) else { return }

            lock.lock()
            steps.append(step)
            lock.unlock()
            DispatchQueue.main.async { [weak self] in
                self?.onStepRecorded?(step)
            }
        }
    }

    private static func isFocusedElementSecure() -> Bool {
        let sys = AXUIElementCreateSystemWide()
        var focusedRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(sys, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
              let focused = focusedRef else {
            return false
        }
        let el = focused as! AXUIElement
        return DesktopSafety.isSecureElement(el)
    }

    private func hitTestAX(at point: CGPoint) -> (role: String, label: String, isSecure: Bool) {
        let sys = AXUIElementCreateSystemWide()
        var elRef: AXUIElement?
        guard AXUIElementCopyElementAtPosition(sys, Float(point.x), Float(point.y), &elRef) == .success,
              let el = elRef else {
            return ("AXUnknown", "", false)
        }
        var roleRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef)
        let role = (roleRef as? String) ?? "AXUnknown"

        var subroleRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXSubroleAttribute as CFString, &subroleRef)
        let subrole = (subroleRef as? String) ?? ""

        let isSecure = DesktopSafety.isSecureElement(el) || subrole == "AXSecureTextField"
        if isSecure {
            return (role, "", true)
        }

        var titleRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXTitleAttribute as CFString, &titleRef)
        var descRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXDescriptionAttribute as CFString, &descRef)
        let rawLabel = (titleRef as? String).flatMap({ $0.isEmpty ? nil : $0 })
            ?? (descRef as? String)
            ?? ""
        return (role, rawLabel, false)
    }
}
