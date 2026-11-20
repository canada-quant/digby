// digby-ax — read the frontmost app's macOS accessibility (AX) tree as a
// bounded JSON element list, and act on ONE element of it (AGT-6).
//
// Built by macos-app/build-app.sh into the bundled agent
// (Contents/Resources/imessage-agent/bin/digby-ax) and signed with the app's
// identity + hardened runtime. The Node agent (imessage-agent/src/computer-ax.ts)
// spawns it; as a child of DigbyHelper it runs under DigbyHelper's
// Accessibility grant (the TCC "responsible process" is the parent the
// LaunchAgent started), so no extra permission entry is needed.
//
// Commands (one JSON object on stdout, always):
//   digby-ax trusted
//       {"ok":true,"trusted":bool}
//   digby-ax tree [--pid N] [--max-depth N] [--max-elements N]
//                 [--max-visited N] [--timeout-ms N] [--max-text N]
//                 [--enable-manual-ax]
//       the frontmost app's focused window (root "w") and menu bar items
//       (root "m"), depth-first, bounded by every limit below.
//   digby-ax act --pid N --path w.3.1 --action <AXPress|AXShowMenu|…|set_value|focus|locate>
//                [--value STR] [--expect-role R] [--expect-subrole S] [--expect-title T]
//                [--timeout-ms N]
//       re-resolves the element by its child-index path, checks it is still
//       the same element (role / subrole / title), then performs the action.
//       Every act reply carries the element's FRESH frame (global points), so
//       the caller can fall back to a real click at its centre.
//
// Privacy: a secure text field (role or subrole AXSecureTextField) never has
// its AXValue read — not truncated, not hashed, not read at all — and
// set_value on one is refused. No other attribute that can hold typed text
// (AXSelectedText, AXStringForRange on secure fields) is ever read.
//
// Limits (defaults; hard caps in brackets): depth 30 [64], emitted elements
// 300 [800], visited nodes 2500 [6000], wall clock 1500 ms [5000], text per
// field 120 chars [500]. Each AX IPC call is capped at 250 ms
// (AXUIElementSetMessagingTimeout on the system-wide element), so a hung app
// cannot hold the helper past its deadline; the Node side also kills it.
//
// Exit codes: 0 ok · 2 usage · 3 not trusted · 4 element not found / stale ·
// 5 action unsupported / not settable / refused · 6 other failure.

import Cocoa
import ApplicationServices

// MARK: - Limits

struct Limits {
    var maxDepth = 30
    var maxElements = 300
    var maxVisited = 2500
    var timeoutMs = 1500
    var maxText = 120

    mutating func clampAll() {
        maxDepth = min(max(maxDepth, 1), 64)
        maxElements = min(max(maxElements, 1), 800)
        maxVisited = min(max(maxVisited, 1), 6000)
        timeoutMs = min(max(timeoutMs, 100), 5000)
        maxText = min(max(maxText, 8), 500)
    }
}

// MARK: - Output

struct OutFrame: Codable {
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

struct OutElement: Codable {
    let path: String
    let depth: Int
    let role: String
    let subrole: String?
    let title: String?
    let description: String?
    let value: String?
    let valueTruncated: Bool?
    let secure: Bool?
    let frame: OutFrame
    let enabled: Bool?
    let focused: Bool?
    let actions: [String]
}

struct TreeOut: Codable {
    let ok: Bool
    let schema: Int
    let pid: Int32
    let app: String?
    let bundleId: String?
    let windowTitle: String?
    let elements: [OutElement]
    let visited: Int
    let truncated: Bool
    let truncatedReason: String?
    let elapsedMs: Int
    let limits: [String: Int]
}

struct ActOut: Codable {
    let ok: Bool
    let code: String?
    let error: String?
    let performed: String?
    let role: String?
    let title: String?
    let frame: OutFrame?
    let actions: [String]?
}

struct SimpleOut: Codable {
    let ok: Bool
    let code: String?
    let error: String?
    let trusted: Bool?
}

func emit<T: Encodable>(_ value: T, exitCode: Int32) -> Never {
    let enc = JSONEncoder()
    if let data = try? enc.encode(value), let s = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
    } else {
        FileHandle.standardOutput.write("{\"ok\":false,\"code\":\"AX_ENCODE\",\"error\":\"could not encode output\"}\n".data(using: .utf8)!)
    }
    exit(exitCode)
}

func fail(_ code: String, _ message: String, exitCode: Int32) -> Never {
    emit(SimpleOut(ok: false, code: code, error: message, trusted: nil), exitCode: exitCode)
}

// MARK: - Text

/// Collapse whitespace/control characters and cap at `max` characters.
/// Returns (text, truncated); nil text when empty.
func clip(_ raw: String?, _ max: Int) -> (String?, Bool) {
    guard let raw = raw else { return (nil, false) }
    var s = ""
    s.reserveCapacity(min(raw.count, max + 1))
    var lastWasSpace = false
    var count = 0
    var truncated = false
    for ch in raw {
        let isSpace = ch.isWhitespace || ch.isNewline || (ch.unicodeScalars.first.map { CharacterSet.controlCharacters.contains($0) } ?? false)
        if isSpace {
            if !lastWasSpace && !s.isEmpty { s.append(" "); count += 1 }
            lastWasSpace = true
        } else {
            s.append(ch)
            count += 1
            lastWasSpace = false
        }
        if count >= max { truncated = true; break }
    }
    let trimmed = s.trimmingCharacters(in: .whitespaces)
    if trimmed.isEmpty { return (nil, false) }
    return (truncated ? trimmed + "…" : trimmed, truncated)
}

// MARK: - AX reads

let BASIC_ATTRS: [String] = [
    "AXRole", "AXSubrole", "AXTitle", "AXDescription",
    "AXPosition", "AXSize", "AXEnabled", "AXFocused", "AXChildren",
]

struct Basic {
    var role = ""
    var subrole: String?
    var title: String?
    var desc: String?
    var frame: CGRect?
    var enabled: Bool?
    var focused: Bool?
    var children: [AXUIElement] = []
}

func isAXErrorValue(_ v: AnyObject) -> Bool {
    if CFGetTypeID(v) == AXValueGetTypeID() {
        return AXValueGetType(v as! AXValue) == .axError
    }
    return false
}

func asPoint(_ v: AnyObject?) -> CGPoint? {
    guard let v = v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    let ax = v as! AXValue
    var p = CGPoint.zero
    guard AXValueGetType(ax) == .cgPoint, AXValueGetValue(ax, .cgPoint, &p) else { return nil }
    return p
}

func asSize(_ v: AnyObject?) -> CGSize? {
    guard let v = v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    let ax = v as! AXValue
    var s = CGSize.zero
    guard AXValueGetType(ax) == .cgSize, AXValueGetValue(ax, .cgSize, &s) else { return nil }
    return s
}

func copyAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success, let value = v else { return nil }
    return value as AnyObject
}

func readBasic(_ el: AXUIElement) -> Basic {
    var b = Basic()
    var values: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(el, BASIC_ATTRS as CFArray, AXCopyMultipleAttributeOptions(), &values)
    var arr: [AnyObject] = []
    if err == .success, let values = values {
        arr = (values as NSArray).map { $0 as AnyObject }
    }
    func at(_ i: Int) -> AnyObject? {
        guard i < arr.count else { return nil }
        let v = arr[i]
        return isAXErrorValue(v) ? nil : v
    }
    if arr.isEmpty {
        // Some apps refuse the batch call — read one by one.
        b.role = (copyAttr(el, "AXRole") as? String) ?? ""
        b.subrole = copyAttr(el, "AXSubrole") as? String
        b.title = copyAttr(el, "AXTitle") as? String
        b.desc = copyAttr(el, "AXDescription") as? String
        if let p = asPoint(copyAttr(el, "AXPosition")), let s = asSize(copyAttr(el, "AXSize")) {
            b.frame = CGRect(origin: p, size: s)
        }
        b.enabled = copyAttr(el, "AXEnabled") as? Bool
        b.focused = copyAttr(el, "AXFocused") as? Bool
        b.children = (copyAttr(el, "AXChildren") as? [AXUIElement]) ?? []
        return b
    }
    b.role = (at(0) as? String) ?? ""
    b.subrole = at(1) as? String
    b.title = at(2) as? String
    b.desc = at(3) as? String
    if let p = asPoint(at(4)), let s = asSize(at(5)) { b.frame = CGRect(origin: p, size: s) }
    b.enabled = at(6) as? Bool
    b.focused = at(7) as? Bool
    b.children = (at(8) as? [AXUIElement]) ?? []
    return b
}

func isSecure(role: String, subrole: String?) -> Bool {
    if role.range(of: "Secure", options: .caseInsensitive) != nil { return true }
    if let s = subrole, s.range(of: "Secure", options: .caseInsensitive) != nil { return true }
    return false
}

func actionNames(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success, let names = names else { return [] }
    let all = (names as NSArray).compactMap { $0 as? String }
    // Custom actions carry multi-line descriptors ("Name:…\nTarget:…") — keep
    // only the standard AX verbs.
    return Array(all.filter { $0.hasPrefix("AX") && !$0.contains("\n") && $0.count <= 42 }.prefix(12))
}

/// Value of a NON-secure element, bounded. Long text (a document) is read
/// through AXStringForRange for the first `max` characters instead of
/// copying the whole AXValue across the IPC boundary.
func readValue(_ el: AXUIElement, max: Int) -> (String?, Bool) {
    if let n = copyAttr(el, "AXNumberOfCharacters") as? Int, n > max * 2 {
        var range = CFRange(location: 0, length: max)
        if let rv = AXValueCreate(.cfRange, &range) {
            var out: CFTypeRef?
            if AXUIElementCopyParameterizedAttributeValue(el, "AXStringForRange" as CFString, rv, &out) == .success,
               let s = out as? String {
                let (t, _) = clip(s, max)
                return (t.map { $0.hasSuffix("…") ? $0 : $0 + "…" }, true)
            }
        }
        return (nil, true)
    }
    guard let v = copyAttr(el, "AXValue") else { return (nil, false) }
    if let s = v as? String { return clip(s, max) }
    if let n = v as? NSNumber { return (n.stringValue, false) }
    return (nil, false)
}

let INTERACTIVE_ROLES: Set<String> = [
    "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXComboBox",
    "AXTextField", "AXTextArea", "AXLink", "AXMenuItem", "AXMenuBarItem", "AXTab", "AXSlider",
    "AXIncrementor", "AXDisclosureTriangle", "AXSwitch", "AXSegmentedControl", "AXDateField",
    "AXColorWell", "AXSearchField",
]
let TEXT_ROLES: Set<String> = ["AXStaticText", "AXHeading", "AXImage", "AXCell", "AXRow", "AXValueIndicator", "AXProgressIndicator"]
let VALUE_ROLES: Set<String> = [
    "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXCheckBox", "AXRadioButton",
    "AXSlider", "AXStaticText", "AXValueIndicator", "AXProgressIndicator", "AXIncrementor",
    "AXDisclosureTriangle", "AXLevelIndicator", "AXDateField", "AXSwitch",
]
/// Structural containers whose own node is never emitted (their children are).
let CONTAINER_ROLES: Set<String> = [
    "AXWindow", "AXScrollArea", "AXSplitGroup", "AXSplitter", "AXLayoutArea", "AXList", "AXOutline",
    "AXTable", "AXBrowser", "AXToolbar", "AXTabGroup", "AXMenuBar", "AXWebArea", "AXSheet", "AXDrawer",
]
/// Containers that clip their children's visible area.
let CLIPPING_ROLES: Set<String> = ["AXWindow", "AXScrollArea", "AXSheet", "AXWebArea"]
/// Subtrees never worth walking for a model (scroll bar parts, rulers).
let SKIP_SUBTREE_ROLES: Set<String> = ["AXScrollBar", "AXRuler", "AXGrowArea"]
let PASSIVE_ACTIONS: Set<String> = ["AXShowMenu", "AXScrollToVisible", "AXShowDefaultUI", "AXShowAlternateUI"]

// MARK: - Roots

func appElement(_ pid: pid_t) -> AXUIElement { AXUIElementCreateApplication(pid) }

func windowRoot(_ app: AXUIElement) -> AXUIElement? {
    if let v = copyAttr(app, "AXFocusedWindow"), CFGetTypeID(v) == AXUIElementGetTypeID() { return (v as! AXUIElement) }
    if let v = copyAttr(app, "AXMainWindow"), CFGetTypeID(v) == AXUIElementGetTypeID() { return (v as! AXUIElement) }
    if let ws = copyAttr(app, "AXWindows") as? [AXUIElement], let w = ws.first { return w }
    return nil
}

func menuBarRoot(_ app: AXUIElement) -> AXUIElement? {
    if let v = copyAttr(app, "AXMenuBar"), CFGetTypeID(v) == AXUIElementGetTypeID() { return (v as! AXUIElement) }
    return nil
}

// MARK: - Walk

final class Walker {
    let limits: Limits
    let started = DispatchTime.now().uptimeNanoseconds
    var visited = 0
    var out: [OutElement] = []
    var truncatedReason: String?

    init(_ limits: Limits) { self.limits = limits }

    func elapsedMs() -> Int { Int((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000) }

    func walk(_ el: AXUIElement, path: String, depth: Int, maxDepth: Int, clip clipRect: CGRect?) {
        if truncatedReason != nil { return }
        if elapsedMs() > limits.timeoutMs { truncatedReason = "timeout"; return }
        if visited >= limits.maxVisited { truncatedReason = "max_visited"; return }
        visited += 1

        let b = readBasic(el)
        if SKIP_SUBTREE_ROLES.contains(b.role) { return }

        var childClip = clipRect
        if let f = b.frame, f.width > 0, f.height > 0 {
            if let c = clipRect, !f.intersects(c) { return } // fully clipped: so is its subtree
            if CLIPPING_ROLES.contains(b.role) { childClip = clipRect.map { $0.intersection(f) } ?? f }
        }

        if !CONTAINER_ROLES.contains(b.role), let f = b.frame, f.width >= 2, f.height >= 2 {
            let secure = isSecure(role: b.role, subrole: b.subrole)
            let interactive = INTERACTIVE_ROLES.contains(b.role)
            let acts = actionNames(el)
            let actionable = acts.contains { !PASSIVE_ACTIONS.contains($0) }
            let (title, _) = clip(b.title, limits.maxText)
            let (desc, _) = clip(b.desc, limits.maxText)
            var value: String?
            var valueTruncated = false
            // PRIVACY: a secure field's value is never read.
            if !secure && VALUE_ROLES.contains(b.role) {
                (value, valueTruncated) = readValue(el, max: limits.maxText)
            }
            let hasText = title != nil || desc != nil || value != nil
            if interactive || actionable || (TEXT_ROLES.contains(b.role) && hasText) {
                if out.count >= limits.maxElements { truncatedReason = "max_elements"; return }
                out.append(OutElement(
                    path: path,
                    depth: depth,
                    role: String(b.role.prefix(64)),
                    subrole: b.subrole.map { String($0.prefix(64)) },
                    title: title,
                    description: desc,
                    value: secure ? nil : value,
                    valueTruncated: (!secure && valueTruncated) ? true : nil,
                    secure: secure ? true : nil,
                    frame: OutFrame(x: Double(f.origin.x), y: Double(f.origin.y), w: Double(f.width), h: Double(f.height)),
                    enabled: b.enabled,
                    focused: (b.focused == true) ? true : nil,
                    actions: acts
                ))
            }
        }

        if depth >= maxDepth { return }
        for (i, child) in b.children.enumerated() {
            walk(child, path: "\(path).\(i)", depth: depth + 1, maxDepth: maxDepth, clip: childClip)
            if truncatedReason != nil { return }
        }
    }
}

// MARK: - Args

var args = Array(CommandLine.arguments.dropFirst())
let command = args.first ?? ""
if !args.isEmpty { args.removeFirst() }

func flag(_ name: String) -> Bool { args.contains(name) }
func opt(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}
func intOpt(_ name: String) -> Int? { opt(name).flatMap { Int($0) } }

// Every AX IPC call from this process is capped (a hung target app cannot
// block a call for the system default of ~6 s).
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.25)

func frontmostPid() -> (pid_t, String?, String?)? {
    if let p = intOpt("--pid"), p > 0 {
        let app = NSRunningApplication(processIdentifier: pid_t(p))
        return (pid_t(p), app?.localizedName, app?.bundleIdentifier)
    }
    guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
    return (app.processIdentifier, app.localizedName, app.bundleIdentifier)
}

// MARK: - Commands

switch command {
case "trusted":
    emit(SimpleOut(ok: true, code: nil, error: nil, trusted: AXIsProcessTrusted()), exitCode: 0)

case "tree":
    guard AXIsProcessTrusted() else {
        fail("AX_NOT_TRUSTED", "Accessibility permission is not granted to the process running digby-ax", exitCode: 3)
    }
    var limits = Limits()
    if let v = intOpt("--max-depth") { limits.maxDepth = v }
    if let v = intOpt("--max-elements") { limits.maxElements = v }
    if let v = intOpt("--max-visited") { limits.maxVisited = v }
    if let v = intOpt("--timeout-ms") { limits.timeoutMs = v }
    if let v = intOpt("--max-text") { limits.maxText = v }
    limits.clampAll()
    guard let front = frontmostPid() else {
        fail("AX_NO_FRONTMOST", "no frontmost application", exitCode: 6)
    }
    let (pid, appName, bundleId) = front
    let app = appElement(pid)
    if flag("--enable-manual-ax") {
        // Chromium / Electron build their web accessibility tree only when an
        // assistive technology asks; this is the documented switch. Opt-in
        // (DIGBY_AX_CHROMIUM=on on the agent) — it costs the app some CPU.
        _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    let walker = Walker(limits)
    var windowTitle: String?
    if let w = windowRoot(app) {
        windowTitle = clip(copyAttr(w, "AXTitle") as? String, limits.maxText).0
        walker.walk(w, path: "w", depth: 0, maxDepth: limits.maxDepth, clip: nil)
    }
    if walker.truncatedReason == nil, let mb = menuBarRoot(app) {
        // Menu bar: the top-level items only (their closed menus are invisible).
        walker.walk(mb, path: "m", depth: 0, maxDepth: 1, clip: nil)
    }
    emit(TreeOut(
        ok: true,
        schema: 1,
        pid: pid,
        app: appName,
        bundleId: bundleId,
        windowTitle: windowTitle,
        elements: walker.out,
        visited: walker.visited,
        truncated: walker.truncatedReason != nil,
        truncatedReason: walker.truncatedReason,
        elapsedMs: walker.elapsedMs(),
        limits: [
            "maxDepth": limits.maxDepth, "maxElements": limits.maxElements, "maxVisited": limits.maxVisited,
            "timeoutMs": limits.timeoutMs, "maxText": limits.maxText,
        ]
    ), exitCode: 0)

case "act":
    guard AXIsProcessTrusted() else {
        fail("AX_NOT_TRUSTED", "Accessibility permission is not granted to the process running digby-ax", exitCode: 3)
    }
    guard let pidV = intOpt("--pid"), pidV > 0, let path = opt("--path"), let action = opt("--action") else {
        fail("AX_USAGE", "act needs --pid, --path and --action", exitCode: 2)
    }
    guard NSRunningApplication(processIdentifier: pid_t(pidV)) != nil else {
        fail("AX_STALE", "the app that owned this element is no longer running", exitCode: 4)
    }
    let app = appElement(pid_t(pidV))
    let parts = path.split(separator: ".").map(String.init)
    guard let head = parts.first else { fail("AX_USAGE", "empty path", exitCode: 2) }
    var cur: AXUIElement?
    switch head {
    case "w": cur = windowRoot(app)
    case "m": cur = menuBarRoot(app)
    default: cur = nil
    }
    for p in parts.dropFirst() {
        guard let c = cur, let i = Int(p), i >= 0 else { cur = nil; break }
        let kids = (copyAttr(c, "AXChildren") as? [AXUIElement]) ?? []
        cur = i < kids.count ? kids[i] : nil
    }
    guard let el = cur else {
        fail("AX_STALE", "the element is no longer at that place in the accessibility tree — the screen changed; take a fresh screenshot", exitCode: 4)
    }
    let b = readBasic(el)
    let frame = b.frame.map { OutFrame(x: Double($0.origin.x), y: Double($0.origin.y), w: Double($0.width), h: Double($0.height)) }
    let acts = actionNames(el)
    let (title, _) = clip(b.title, 120)
    func reply(_ ok: Bool, _ code: String?, _ error: String?, _ performed: String?, _ exitCode: Int32) -> Never {
        emit(ActOut(ok: ok, code: code, error: error, performed: performed, role: b.role, title: title, frame: frame, actions: acts), exitCode: exitCode)
    }
    // Same element? Role must match; subrole and title when the caller knew them.
    if let r = opt("--expect-role"), !r.isEmpty, r != b.role {
        reply(false, "AX_STALE", "the element at that place is now a \(b.role), not a \(r) — the screen changed; take a fresh screenshot", nil, 4)
    }
    if let s = opt("--expect-subrole"), !s.isEmpty, s != (b.subrole ?? "") {
        reply(false, "AX_STALE", "the element at that place changed (subrole \(b.subrole ?? "none"), expected \(s)) — take a fresh screenshot", nil, 4)
    }
    if let t = opt("--expect-title"), !t.isEmpty {
        let expected = clip(t, 120).0 ?? ""
        let now = title ?? clip(b.desc, 120).0 ?? ""
        if expected.trimmingCharacters(in: CharacterSet(charactersIn: "…")) != now.trimmingCharacters(in: CharacterSet(charactersIn: "…")) &&
            !now.hasPrefix(expected.replacingOccurrences(of: "…", with: "")) {
            reply(false, "AX_STALE", "the element at that place is now \"\(now)\", not \"\(expected)\" — take a fresh screenshot", nil, 4)
        }
    }
    let secure = isSecure(role: b.role, subrole: b.subrole)
    switch action {
    case "locate":
        reply(true, nil, nil, "locate", 0)
    case "set_value":
        if secure {
            reply(false, "AX_SECURE_REFUSED", "secure (password) fields are never set by element id", nil, 5)
        }
        var settable: DarwinBoolean = false
        guard AXUIElementIsAttributeSettable(el, "AXValue" as CFString, &settable) == .success, settable.boolValue else {
            reply(false, "AX_NOT_SETTABLE", "this element's value cannot be set through accessibility", nil, 5)
        }
        let value = opt("--value") ?? ""
        _ = AXUIElementSetAttributeValue(el, "AXFocused" as CFString, kCFBooleanTrue)
        let err = AXUIElementSetAttributeValue(el, "AXValue" as CFString, value as CFString)
        if err != .success {
            reply(false, "AX_SET_FAILED", "setting the value failed (AXError \(err.rawValue))", nil, 5)
        }
        reply(true, nil, nil, "set_value", 0)
    case "focus":
        var settable: DarwinBoolean = false
        guard AXUIElementIsAttributeSettable(el, "AXFocused" as CFString, &settable) == .success, settable.boolValue else {
            reply(false, "AX_NOT_SETTABLE", "this element cannot take keyboard focus through accessibility", nil, 5)
        }
        let err = AXUIElementSetAttributeValue(el, "AXFocused" as CFString, kCFBooleanTrue)
        if err != .success { reply(false, "AX_SET_FAILED", "focusing failed (AXError \(err.rawValue))", nil, 5) }
        reply(true, nil, nil, "focus", 0)
    default:
        guard action.hasPrefix("AX"), !action.contains("\n"), action.count <= 42 else {
            reply(false, "AX_USAGE", "unknown action \(action)", nil, 2)
        }
        guard acts.contains(action) else {
            reply(false, "AX_UNSUPPORTED", "this element does not support \(action) (it supports: \(acts.isEmpty ? "none" : acts.joined(separator: ", ")))", nil, 5)
        }
        let err = AXUIElementPerformAction(el, action as CFString)
        if err != .success {
            reply(false, "AX_ACTION_FAILED", "\(action) failed (AXError \(err.rawValue))", nil, 5)
        }
        reply(true, nil, nil, action, 0)
    }

default:
    fail("AX_USAGE", "usage: digby-ax trusted | tree [limits] | act --pid N --path P --action A", exitCode: 2)
}
