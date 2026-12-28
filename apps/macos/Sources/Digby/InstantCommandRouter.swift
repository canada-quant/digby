import ApplicationServices
import Cocoa
import CoreGraphics
import Foundation
import Vision

// ── Zero-LLM Instant Local Command Lane (85–250 ms) ──────────────────────────
// Executes safe, unambiguous desktop & browser commands locally inside Digby.app
// with ZERO model round-trips:
//   - Multilingual stop / cancel
//   - Scroll & page up/down + 15 s "again" / "a little more" repeat memory
//   - App-class-gated browser chords (Safari, Chrome, Arc, Brave, Edge, Firefox,
//     Orion, Vivaldi, Opera, Dia, Digby Sidebar)
//   - AX window tiling presets ("left half", "right half", quarters, "maximize",
//     "center", "50/50 Chrome and Terminal")
//   - "click number N" bound directly to AnnotationOverlayController AX badges
//   - Strict ExactLabel Vision Fast OCR click (~85 ms warm, unique
//     collision-checked match, never clicks inside SecureFieldMask rects)
//   - 2.5 s LocalExecutionRecord duplicate suppression

enum WindowLayoutPreset: Equatable {
    case leftHalf
    case rightHalf
    case topHalf
    case bottomHalf
    case topLeftQuarter
    case topRightQuarter
    case bottomLeftQuarter
    case bottomRightQuarter
    case maximize
    case center
    case splitPair(leftApp: String, rightApp: String)

    /// Compute target Quartz rect inside the visible screen work area.
    func frame(in visible: CGRect) -> CGRect {
        let w = visible.width
        let h = visible.height
        let x = visible.origin.x
        let y = visible.origin.y
        switch self {
        case .leftHalf:
            return CGRect(x: x, y: y, width: floor(w / 2), height: h)
        case .rightHalf:
            return CGRect(x: x + floor(w / 2), y: y, width: ceil(w / 2), height: h)
        case .topHalf:
            return CGRect(x: x, y: y, width: w, height: floor(h / 2))
        case .bottomHalf:
            return CGRect(x: x, y: y + floor(h / 2), width: w, height: ceil(h / 2))
        case .topLeftQuarter:
            return CGRect(x: x, y: y, width: floor(w / 2), height: floor(h / 2))
        case .topRightQuarter:
            return CGRect(x: x + floor(w / 2), y: y, width: ceil(w / 2), height: floor(h / 2))
        case .bottomLeftQuarter:
            return CGRect(x: x, y: y + floor(h / 2), width: floor(w / 2), height: ceil(h / 2))
        case .bottomRightQuarter:
            return CGRect(x: x + floor(w / 2), y: y + floor(h / 2), width: ceil(w / 2), height: ceil(h / 2))
        case .maximize:
            return visible
        case .center:
            let cw = round(w * 0.72)
            let ch = round(h * 0.80)
            return CGRect(x: x + round((w - cw) / 2), y: y + round((h - ch) / 2), width: cw, height: ch)
        case .splitPair:
            return CGRect(x: x, y: y, width: floor(w / 2), height: h)
        }
    }
}

enum InstantCommand: Equatable {
    case stop
    case scroll(direction: String, amount: Int)
    case repeatLast(scale: Double)
    case browserChord(key: String, modifiers: [String], label: String)
    case windowLayout(WindowLayoutPreset)
    case clickNumber(Int)
    case showNumbers
    case clearAnnotations
    case exactLabelClick(label: String, literal: Bool, clicks: Int, button: String)
}

struct OCRCandidate: Equatable {
    let text: String
    let rect: CGRect // Quartz screen coordinates
}

enum ExactLabelMatchResult: Equatable {
    case matched(OCRCandidate)
    case notFound
    case ambiguous(Int)
    case blockedSecure
}

/// Strict collision-checked label matcher (ExactLabel discipline):
/// strips spoken UI descriptors ("button", "tab", "link", "the ") unless quoted,
/// rejects negated/multi-clause queries, rejects ambiguous 2+ hits, and never
/// clicks inside a SecureFieldMask masked rect.
enum ExactLabelMatcher {
    private static let descriptors: Set<String> = [
        "button", "field", "tab", "link", "checkbox", "menu", "icon", "item",
    ]
    private static let multiClauseWords: Set<String> = [
        "and", "or", "then", "not", "never", "unless", "if", "except",
        "instead", "but", "without", "before", "after", "when", "while",
    ]

    static func spelling(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
    }

    static func searchKey(_ raw: String) -> String {
        let lower = raw.lowercased()
        let cleaned = lower.unicodeScalars.map { scalar -> Character in
            if CharacterSet.alphanumerics.contains(scalar) || CharacterSet.whitespaces.contains(scalar) {
                return Character(scalar)
            }
            return " "
        }
        return String(cleaned).split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    static func variants(for query: String, literal: Bool) -> Set<String> {
        var value = spelling(query)
        var out: Set<String> = [value]
        guard !literal else { return out }
        if let last = value.last, ".?!".contains(last) {
            value.removeLast()
            out.insert(value)
        }
        let bare = value.hasPrefix("the ") ? String(value.dropFirst(4)) : value
        guard !descriptors.contains(bare) else { return out }
        out.insert(bare)
        if let lastTok = value.split(separator: " ").last, descriptors.contains(String(lastTok)) {
            for candidate in [value, bare] where candidate.count > lastTok.count {
                out.insert(String(candidate.dropLast(lastTok.count + 1)))
            }
        }
        return out
    }

    static func isEligibleQuery(_ query: String, literal: Bool) -> Bool {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 64, !trimmed.contains("\n") else { return false }
        if literal { return true }
        let words = searchKey(trimmed).split(separator: " ").map(String.init)
        guard !words.isEmpty, words.count <= 6 else { return false }
        return !words.contains(where: { multiClauseWords.contains($0) })
    }

    static func match(
        query: String,
        literal: Bool,
        candidates: [OCRCandidate],
        maskedRects: [CGRect] = []
    ) -> ExactLabelMatchResult {
        guard isEligibleQuery(query, literal: literal) else { return .notFound }
        let names = variants(for: query, literal: literal)
        let keys = Set(names.map { searchKey($0) }).subtracting([""])
        guard !keys.isEmpty else { return .notFound }

        let hits = candidates.filter { keys.contains(searchKey($0.text)) }
        guard !hits.isEmpty else { return .notFound }
        guard hits.count == 1, let single = hits.first, names.contains(spelling(single.text)) else {
            return .ambiguous(hits.count)
        }
        guard !single.rect.isEmpty else { return .notFound }
        let center = CGPoint(x: single.rect.midX, y: single.rect.midY)
        if maskedRects.contains(where: { $0.contains(center) || $0.intersects(single.rect) }) {
            return .blockedSecure
        }
        return .matched(single)
    }
}

/// 2.5 s duplicate suppression guard so a command executed on the
/// zero-LLM local lane is never re-executed if a cloud stream echoes it.
struct LocalDuplicateGuard {
    struct Entry {
        let key: String
        let timestamp: TimeInterval
    }

    let windowSeconds: TimeInterval
    private var entries: [Entry] = []

    init(windowSeconds: TimeInterval = 2.5) {
        self.windowSeconds = windowSeconds
    }

    mutating func record(_ commandKey: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        prune(now: now)
        entries.append(Entry(key: ExactLabelMatcher.searchKey(commandKey), timestamp: now))
    }

    mutating func isDuplicate(_ commandKey: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        prune(now: now)
        let norm = ExactLabelMatcher.searchKey(commandKey)
        return entries.contains(where: { $0.key == norm })
    }

    private mutating func prune(now: TimeInterval) {
        entries.removeAll { now - $0.timestamp > windowSeconds }
    }
}

/// Zero-LLM Instant Local Command Parser & Executor.
final class InstantCommandRouter {
    static let shared = InstantCommandRouter()

    static let browserBundleIDs: Set<String> = [
        "com.apple.Safari",
        "com.apple.SafariTechnologyPreview",
        "com.google.Chrome",
        "com.google.Chrome.canary",
        "company.thebrowser.Browser", // Arc
        "company.thebrowser.dia",     // Dia
        "com.brave.Browser",
        "com.microsoft.edgemac",
        "org.mozilla.firefox",
        "com.kagi.kagimacOS",         // Orion
        "com.vivaldi.Vivaldi",
        "com.operasoftware.Opera",
    ]

    private let lock = NSLock()
    private var lastRepeatable: (command: InstantCommand, timestamp: TimeInterval)?
    private var duplicateGuard = LocalDuplicateGuard(windowSeconds: 2.5)
    static let repeatMemorySeconds: TimeInterval = 15.0

    /// Parse a spoken/typed utterance into a zero-LLM local command if safe & unambiguous.
    static func parse(_ raw: String, frontmostBundleID: String? = nil) -> InstantCommand? {
        let stripped = SpeechEndpointPolicy.stripWakeAddress(raw) ?? raw
        var text = stripped.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 140, !text.contains("\n") else { return nil }

        // Strip polite leading prefixes ("please ", "can you ", "could you ").
        let politePrefixes = ["please ", "can you ", "could you ", "would you "]
        for p in politePrefixes {
            if text.lowercased().hasPrefix(p) {
                text = String(text.dropFirst(p.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        while let last = text.last, ".?!".contains(last) {
            text.removeLast()
        }
        let lower = text.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        guard !lower.isEmpty else { return nil }

        // 1. Multilingual Stop / Cancel
        if SpeechEndpointPolicy.isStopCommand(lower) {
            return .stop
        }

        // 2. Repeat memory ("again", "a little more", "keep going")
        if ["again", "do it again", "repeat", "one more time", "keep going"].contains(lower) {
            return .repeatLast(scale: 1.0)
        }
        if ["a little more", "little more", "slightly more", "more"].contains(lower) {
            return .repeatLast(scale: 0.6)
        }

        // 3. Scroll & Page
        switch lower {
        case "scroll down": return .scroll(direction: "down", amount: 8)
        case "scroll up": return .scroll(direction: "up", amount: 8)
        case "scroll down more", "scroll down a lot": return .scroll(direction: "down", amount: 16)
        case "scroll up more", "scroll up a lot": return .scroll(direction: "up", amount: 16)
        case "page down": return .scroll(direction: "down", amount: 22)
        case "page up": return .scroll(direction: "up", amount: 22)
        default: break
        }

        // 4. Annotation & Set-of-Mark ("show numbers", "clear marks", "click number 3")
        if ["show numbers", "number everything", "label screen", "show badges"].contains(lower) {
            return .showNumbers
        }
        if ["clear", "clear marks", "clear annotations", "clear drawings", "hide numbers", "hide badges"].contains(lower) {
            return .clearAnnotations
        }
        if let num = parseClickNumber(lower) {
            return .clickNumber(num)
        }

        // 5. Window Layout Presets
        if let layout = parseWindowLayout(text, lower: lower) {
            return .windowLayout(layout)
        }

        // 6. App-class-gated Browser Chords (ONLY when frontmost app is a browser!)
        let isBrowser = frontmostBundleID.map { browserBundleIDs.contains($0) } ?? false
        if isBrowser, let chord = parseBrowserChord(lower) {
            return chord
        }

        // 7. Strict ExactLabel Click ("click Save", "double click Inbox", "right click Drafts")
        let clickPrefixes: [(String, Int, String)] = [
            ("double click on ", 2, "left"),
            ("double click ", 2, "left"),
            ("double-click ", 2, "left"),
            ("right click on ", 1, "right"),
            ("right click ", 1, "right"),
            ("right-click ", 1, "right"),
            ("click on ", 1, "left"),
            ("click ", 1, "left"),
            ("tap on ", 1, "left"),
            ("tap ", 1, "left"),
        ]
        for (prefix, clicks, button) in clickPrefixes where lower.hasPrefix(prefix) {
            var tail = String(text.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            let normalizedTail = tail.replacingOccurrences(of: "“", with: "\"").replacingOccurrences(of: "”", with: "\"")
            let literal = normalizedTail.hasPrefix("\"") && normalizedTail.hasSuffix("\"") && normalizedTail.count >= 2
            if literal {
                tail = String(normalizedTail.dropFirst().dropLast())
            }
            if ExactLabelMatcher.isEligibleQuery(tail, literal: literal) {
                return .exactLabelClick(label: tail, literal: literal, clicks: clicks, button: button)
            }
            return nil
        }

        return nil
    }

    private static func parseClickNumber(_ lower: String) -> Int? {
        let patterns = [
            #"^(?:click|press|tap|select|choose)\s+(?:number\s+|badge\s+|#)?(\d{1,3})$"#,
            #"^number\s+(\d{1,3})$"#,
        ]
        for p in patterns {
            if let rx = try? NSRegularExpression(pattern: p, options: [.caseInsensitive]),
               let m = rx.firstMatch(in: lower, range: NSRange(lower.startIndex..., in: lower)),
               let r = Range(m.range(at: 1), in: lower),
               let n = Int(lower[r]), n > 0 {
                return n
            }
        }
        return nil
    }

    private static func parseBrowserChord(_ lower: String) -> InstantCommand? {
        switch lower {
        case "back", "go back":
            return .browserChord(key: "[", modifiers: ["cmd"], label: "Browser Back")
        case "forward", "go forward":
            return .browserChord(key: "]", modifiers: ["cmd"], label: "Browser Forward")
        case "reload", "refresh", "reload page", "refresh page":
            return .browserChord(key: "r", modifiers: ["cmd"], label: "Reload Page")
        case "new tab", "open new tab":
            return .browserChord(key: "t", modifiers: ["cmd"], label: "New Tab")
        case "next tab":
            return .browserChord(key: "tab", modifiers: ["ctrl"], label: "Next Tab")
        case "previous tab", "prev tab", "last tab":
            return .browserChord(key: "tab", modifiers: ["ctrl", "shift"], label: "Previous Tab")
        case "find", "find on page":
            return .browserChord(key: "f", modifiers: ["cmd"], label: "Find on Page")
        case "zoom in":
            return .browserChord(key: "=", modifiers: ["cmd"], label: "Zoom In")
        case "zoom out":
            return .browserChord(key: "-", modifiers: ["cmd"], label: "Zoom Out")
        case "reset zoom", "actual size":
            return .browserChord(key: "0", modifiers: ["cmd"], label: "Reset Zoom")
        default:
            return nil
        }
    }

    private static func parseWindowLayout(_ original: String, lower: String) -> WindowLayoutPreset? {
        switch lower {
        case "left half", "snap left", "tile left", "move window left": return .leftHalf
        case "right half", "snap right", "tile right", "move window right": return .rightHalf
        case "top half", "snap top": return .topHalf
        case "bottom half", "snap bottom": return .bottomHalf
        case "top left quarter", "top left": return .topLeftQuarter
        case "top right quarter", "top right": return .topRightQuarter
        case "bottom left quarter", "bottom left": return .bottomLeftQuarter
        case "bottom right quarter", "bottom right": return .bottomRightQuarter
        case "maximize", "maximize window", "fill screen": return .maximize
        case "center window", "center": return .center
        default: break
        }
        // "50/50 Chrome and Terminal" or "split Safari and Notes"
        if let rx = try? NSRegularExpression(
            pattern: #"^(?:50\s*/\s*50|split(?:\s+screen)?)\s+([A-Za-z0-9 ._-]{2,32})\s+and\s+([A-Za-z0-9 ._-]{2,32})$"#,
            options: [.caseInsensitive]
        ),
           let m = rx.firstMatch(in: original, range: NSRange(original.startIndex..., in: original)),
           let r1 = Range(m.range(at: 1), in: original),
           let r2 = Range(m.range(at: 2), in: original) {
            let left = String(original[r1]).trimmingCharacters(in: .whitespacesAndNewlines)
            let right = String(original[r2]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !left.isEmpty && !right.isEmpty {
                return .splitPair(leftApp: left, rightApp: right)
            }
        }
        return nil
    }

    /// Check whether a command was already executed locally within the 2.5 s dedup window.
    func shouldSuppressDuplicate(_ raw: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return duplicateGuard.isDuplicate(raw, now: now)
    }

    /// Parse a pure single-app open/switch/launch command ("open Antigravity",
    /// "switch to Safari", "launch anti-gravity app") for sub-30 ms zero-LLM
    /// execution. Returns `nil` for compound commands ("open Antigravity and click Top 1%"),
    /// URLs, or vague phrases so the Live Brain handles multi-step work cleanly.
    static func parseInstantAppLaunch(_ raw: String) -> String? {
        let stripped = SpeechEndpointPolicy.stripWakeAddress(raw) ?? raw
        var text = stripped.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 72, !text.contains("\n") else { return nil }

        let politePrefixes = ["please ", "can you ", "could you ", "would you ", "just "]
        for p in politePrefixes {
            if text.lowercased().hasPrefix(p) {
                text = String(text.dropFirst(p.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        while let last = text.last, ".?!".contains(last) {
            text.removeLast()
        }
        let lower = text.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        let launchPrefixes = [
            "switch to ", "go to ", "bring up ", "focus ", "activate ",
            "open up ", "open ", "launch ", "start ",
        ]
        var target: String? = nil
        for prefix in launchPrefixes where lower.hasPrefix(prefix) {
            target = String(text.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            break
        }
        guard var app = target, !app.isEmpty else { return nil }
        if app.lowercased().hasPrefix("the ") {
            app = String(app.dropFirst(4)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if app.lowercased().hasPrefix("my ") {
            app = String(app.dropFirst(3)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if app.lowercased().hasSuffix(" app") {
            app = String(app.dropLast(4)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard !app.isEmpty else { return nil }

        let appLower = app.lowercased()
        // Reject URLs/domains and multi-clause instructions so Live Brain handles them!
        if appLower.contains("://") || appLower.contains(".com") || appLower.contains(".ai")
            || appLower.contains(".org") || appLower.contains(".io") || appLower.contains(".ca")
            || appLower.contains("/") {
            return nil
        }
        let forbiddenTokens: Set<String> = [
            "and", "then", "on", "in", "under", "called", "named", "with", "for",
            "to", "click", "type", "search", "find", "check", "send", "write",
            "tab", "window", "link", "page", "file", "folder", "session", "chat",
        ]
        let words = appLower.split(whereSeparator: \.isWhitespace).map(String.init)
        guard words.count >= 1 && words.count <= 3 else { return nil }
        if words.contains(where: { forbiddenTokens.contains($0) }) { return nil }
        return app
    }

    /// Execute a pure single-app open/switch locally (<30 ms, zero LLM).
    /// Returns a crisp HUD confirmation message (e.g. "Opened Antigravity") on success,
    /// or `nil` if the utterance isn't a pure single-app launch or app isn't found.
    func tryOpenSingleApp(
        _ raw: String,
        mode: DesktopActuator.ExecutionMode = .drive,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> String? {
        guard mode != .guide else { return nil }
        guard let appName = Self.parseInstantAppLaunch(raw) else { return nil }
        lock.lock()
        let dup = duplicateGuard.isDuplicate(raw, now: now)
        lock.unlock()
        if dup { return "Opened \(appName)" }

        let outcome = DesktopActuator.shared.openTarget(appName, mode: mode)
        guard outcome.ok else { return nil }
        lock.lock()
        duplicateGuard.record(raw, now: now)
        lock.unlock()
        return outcome.note ?? "Opened \(appName)"
    }

    /// Try to execute a spoken/typed utterance locally with ZERO LLM calls.
    /// Returns true if handled locally (caller must NOT send to chat/LLM).
    @discardableResult
    func tryExecute(_ raw: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        let frontBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        guard let parsed = Self.parse(raw, frontmostBundleID: frontBundle) else { return false }

        // Resolve .repeatLast against 15 s memory before execution.
        let effective: InstantCommand
        if case .repeatLast(let scale) = parsed {
            lock.lock()
            let saved = lastRepeatable
            lock.unlock()
            guard let prev = saved, now - prev.timestamp <= Self.repeatMemorySeconds else { return false }
            if case .scroll(let dir, let amt) = prev.command {
                effective = .scroll(direction: dir, amount: max(2, Int(round(Double(amt) * scale))))
            } else {
                effective = prev.command
            }
        } else {
            effective = parsed
        }

        // Duplicate suppression against echoing cloud/local double-firing.
        if effective != .stop {
            lock.lock()
            let dup = duplicateGuard.isDuplicate(raw, now: now)
            lock.unlock()
            if dup { return true }
        }

        let handled = executeResolved(effective)
        if handled {
            lock.lock()
            duplicateGuard.record(raw, now: now)
            switch effective {
            case .scroll, .browserChord:
                lastRepeatable = (effective, now)
            default:
                break
            }
            lock.unlock()
        }
        return handled
    }

    private func executeResolved(_ cmd: InstantCommand) -> Bool {
        switch cmd {
        case .stop:
            NativeTTSPlayer.shared.bargeInStop()
            DesktopActuator.shared.cancelCurrentWork()
            AnnotationOverlayController.shared.clearAll()
            return true

        case .scroll(let direction, let amount):
            let res = DesktopActuator.shared.scroll(direction: direction, amount: amount, at: nil, mode: .drive)
            return res.ok

        case .browserChord(let key, let modifiers, _):
            let res = DesktopActuator.shared.pressKey(key: key, modifiers: modifiers, mode: .drive)
            return res.ok

        case .windowLayout(let preset):
            let quartzVisible: CGRect
            if Thread.isMainThread, let mainScreen = NSScreen.main {
                let visible = mainScreen.visibleFrame
                let primaryHeight = NSScreen.screens.first?.frame.height ?? visible.height
                quartzVisible = CGRect(
                    x: visible.origin.x,
                    y: primaryHeight - visible.maxY,
                    width: visible.width,
                    height: visible.height
                )
            } else {
                let mainBounds = CGDisplayBounds(CGMainDisplayID())
                let menuBarH: CGFloat = 28.0
                quartzVisible = CGRect(
                    x: mainBounds.origin.x,
                    y: mainBounds.origin.y + menuBarH,
                    width: max(640, mainBounds.width),
                    height: max(400, mainBounds.height - menuBarH)
                )
            }
            switch preset {
            case .splitPair(let leftApp, let rightApp):
                let leftRect = WindowLayoutPreset.leftHalf.frame(in: quartzVisible)
                let rightRect = WindowLayoutPreset.rightHalf.frame(in: quartzVisible)
                let r1 = DesktopActuator.shared.placeWindow(appName: leftApp, rect: leftRect, mode: .drive)
                let r2 = DesktopActuator.shared.placeWindow(appName: rightApp, rect: rightRect, mode: .drive)
                return r1.ok || r2.ok
            default:
                let rect = preset.frame(in: quartzVisible)
                return DesktopActuator.shared.placeWindow(appName: nil, rect: rect, mode: .drive).ok
            }

        case .showNumbers:
            let snap = AccessibilityEngine.shared.captureTree()
            guard snap.ok, !snap.elements.isEmpty else { return false }
            AnnotationOverlayController.shared.showNumbers(from: snap.elements)
            return true

        case .clearAnnotations:
            AnnotationOverlayController.shared.clearAll()
            return true

        case .clickNumber(let n):
            guard let badge = AnnotationOverlayController.shared.badge(forNumber: n) else { return false }
            AnnotationOverlayController.shared.clearAll()
            let res = DesktopActuator.shared.click(at: badge.center, button: "left", clicks: 1, mode: .drive)
            return res.ok

        case .exactLabelClick(let label, let literal, let clicks, let button):
            return runExactLabelFastOCRClick(label: label, literal: literal, clicks: clicks, button: button)

        case .repeatLast:
            return false
        }
    }

    /// Vision Fast OCR (~85 ms warm) with strict ExactLabelMatcher collision check
    /// and SecureFieldMask exclusion. Falls back to LLM if not found or ambiguous.
    private func runExactLabelFastOCRClick(label: String, literal: Bool, clicks: Int, button: String) -> Bool {
        guard let shot = ScreenStreamManager.shared.latestRawImage(for: nil) else { return false }
        let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let maskVerdict = SecureFieldMask.shared.verdict(for: .screen(frontPid: frontPid))
        let maskedQuartzRects: [CGRect]
        switch maskVerdict {
        case .hold:
            return false // Fail-closed when secure-field masking cannot verify safety
        case .mask(let rects):
            maskedQuartzRects = rects
        }

        let candidates = Self.recognizeFastText(in: shot.image, displayBounds: shot.bounds)
        guard case .matched(let hit) = ExactLabelMatcher.match(
            query: label,
            literal: literal,
            candidates: candidates,
            maskedRects: maskedQuartzRects
        ) else {
            return false
        }

        let center = CGPoint(x: hit.rect.midX, y: hit.rect.midY)
        let res = DesktopActuator.shared.click(at: center, button: button, clicks: clicks, mode: .drive)
        return res.ok
    }

    /// Run Vision `.fast` text recognition over a CGImage and map bounding boxes
    /// into Quartz top-left display coordinates.
    static func recognizeFastText(in image: CGImage, displayBounds: CGRect) -> [OCRCandidate] {
        var results: [OCRCandidate] = []
        let request = VNRecognizeTextRequest { req, _ in
            guard let obs = req.results as? [VNRecognizedTextObservation] else { return }
            for o in obs {
                guard let top = o.topCandidates(1).first else { continue }
                let str = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !str.isEmpty else { continue }
                // Vision boundingBox is normalized [0..1] bottom-left origin; convert to Quartz top-left.
                let bb = o.boundingBox
                let rect = CGRect(
                    x: displayBounds.origin.x + bb.origin.x * displayBounds.width,
                    y: displayBounds.origin.y + (1.0 - bb.origin.y - bb.height) * displayBounds.height,
                    width: bb.width * displayBounds.width,
                    height: bb.height * displayBounds.height
                )
                results.append(OCRCandidate(text: str, rect: rect))
            }
        }
        request.recognitionLevel = .fast
        request.usesLanguageCorrection = false
        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        try? handler.perform([request])
        return results
    }
}

// ── Unified Voice & Live-Pill Intent Router ──────────────────────────────────
// Routes spoken/typed utterances originating from `DigbyLiveHUD` (or wake-
// addressed `"Digby, ..."`) across zero-LLM instant local actions, reply
// capsule restyling, read-only Guide mode, background app control, interactive
// Drive control, and plain conversational chat.

enum UnifiedIntent: Equatable {
    case stop
    case instantLocal(InstantCommand)
    case restyleCaption(color: String?, fontSizeDelta: Int)
    case guide(query: String)
    case backgroundAction(task: String, appHint: String?)
    case driveAction(task: String)
    case chat(prompt: String)
}

enum UnifiedIntentRouter {
    private static let guidePrefixes = [
        "where do i ", "where is ", "show me where ", "show me how ",
        "how do i ", "point to ", "highlight ", "circle ", "guide me ",
        "walk me through ", "annotate ",
    ]

    private static let backgroundMarkers = [
        "in the background", "without moving my mouse", "without stealing focus",
        "keep my cursor", "silently ", "quietly ",
    ]

    private static let desktopActionPrefixes = [
        "open ", "launch ", "switch to ", "click ", "double click ", "right click ",
        "drag ", "draw ", "type ", "press ", "move ", "resize ", "fill ", "fill out ",
        "close ", "minimize ", "maximize ", "scroll ", "select ", "copy ", "paste ",
        "take a screenshot", "check my screen", "look at my screen",
    ]

    private static let colorKeywords = ["red", "green", "cyan", "blue", "yellow", "white"]

    /// Classify an utterance from the floating Digby Live pill or wake-word voice.
    /// `defaultMode` (`drive_background` | `background` | `guide`) sets the user's
    /// preferred posture for desktop tasks when the prompt does not override it.
    static func route(
        _ raw: String,
        frontmostBundleID: String? = nil,
        defaultMode: String = "drive_background"
    ) -> UnifiedIntent {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .chat(prompt: "") }

        if SpeechEndpointPolicy.isStopCommand(trimmed) {
            return .stop
        }

        let body = (SpeechEndpointPolicy.stripWakeAddress(trimmed) ?? trimmed)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return .chat(prompt: trimmed) }

        let lower = body.lowercased()

        // 1. Live reply-capsule restyle commands ("make that bigger and red")
        if let restyle = parseCaptionRestyle(lower) {
            return restyle
        }

        // 2. Zero-LLM Instant Local Lane (scroll, browser chords, window layouts, ExactLabel, click number N)
        if let instant = InstantCommandRouter.parse(body, frontmostBundleID: frontmostBundleID) {
            if instant == .stop { return .stop }
            return .instantLocal(instant)
        }

        // 3. Explicit Guidance Mode ("where do I...", "show me how...", "circle...")
        if guidePrefixes.contains(where: { lower.hasPrefix($0) }) {
            return .guide(query: body)
        }

        // 4. Explicit Background Control ("in the background...", "without moving my mouse...")
        if backgroundMarkers.contains(where: { lower.contains($0) }) {
            return .backgroundAction(task: body, appHint: extractAppHint(from: body))
        }

        // 5. General Desktop Action Verbs -> respect user's defaultLiveMode posture
        if desktopActionPrefixes.contains(where: { lower.hasPrefix($0) }) {
            switch defaultMode {
            case "guide":
                return .guide(query: body)
            case "background":
                return .backgroundAction(task: body, appHint: extractAppHint(from: body))
            default:
                return .driveAction(task: body)
            }
        }

        return .chat(prompt: body)
    }

    private static func parseCaptionRestyle(_ lower: String) -> UnifiedIntent? {
        let wantsBigger = lower.contains("bigger") || lower.contains("larger") || lower.contains("increase font")
        let wantsSmaller = lower.contains("smaller") || lower.contains("decrease font")
        let matchedColor = colorKeywords.first(where: { color in
            lower.contains("in \(color)") || lower.contains("make it \(color)") || lower.contains("turn it \(color)") || lower == color
        })
        let mentionsStyleContext = lower.contains("text") || lower.contains("caption") || lower.contains("reply")
            || lower.contains("that") || lower.contains("font") || lower.contains("it")
            || lower.hasPrefix("bigger") || lower.hasPrefix("smaller")
        guard (wantsBigger || wantsSmaller || matchedColor != nil) && (mentionsStyleContext || matchedColor != nil) else {
            return nil
        }
        let delta = wantsBigger ? 3 : (wantsSmaller ? -3 : 0)
        return .restyleCaption(color: matchedColor, fontSizeDelta: delta)
    }

    private static func extractAppHint(from body: String) -> String? {
        let knownApps = [
            "Slack", "Chrome", "Google Chrome", "Safari", "Finder", "Mail",
            "Notes", "Calendar", "Messages", "Terminal", "Xcode", "Linear",
            "Notion", "Figma", "Spotify", "Discord", "Zoom",
        ]
        let lower = body.lowercased()
        return knownApps.first(where: { lower.contains($0.lowercased()) })
    }
}
