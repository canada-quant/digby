import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import Foundation

// ── Fail-Closed Pre-JPEG Password Field Redaction ────────────────────────────
// Probes Accessibility for focused & visible password fields (bounds only —
// NEVER reads password values) and blacks out those rects directly in the
// frame bitmap BEFORE JPEG encoding.
//
// Fail-closed invariant:
//   - If Accessibility is off, AX times out / errors, focused password field
//     has missing/empty/non-finite bounds, or a web page hides its AX tree,
//     returns `.hold(reason)` so the frame is NEVER transmitted to any model.
//   - Background window scans (bounded at 1,500 nodes / 0.30s) discover other
//     visible password fields in the frontmost / scoped app and cache them for
//     0.5s so every frame stays fast.
//   - Any Chromium / Electron PID whose `AXManualAccessibility` attribute is
//     flipped is persisted with its BSD ProcessIdentity so a crash or SIGKILL
//     cleanly restores it on next launch.

final class SecureFieldMask {
    static let shared = SecureFieldMask()

    enum Verdict: Equatable {
        /// Black out these Quartz global-point rectangles, then encode/send.
        case mask([CGRect])
        /// Fail closed: do NOT transmit this frame.
        case hold(HoldReason)
    }

    enum HoldReason: String, Equatable {
        case noAccess = "Accessibility is off, so password fields cannot be hidden."
        case noBounds = "A password field is focused without readable screen bounds."
        case focusedUnknown = "Could not verify whether the focused field is a password field."
        case webFieldUnknown = "Could not verify password fields inside the active web page."
        case webPageHidden = "The active web page does not expose content to Accessibility."
        case webPageTooLarge = "The active web page exceeded the password-field scan budget."

        var overlayMessage: String {
            switch self {
            case .noAccess: return "Allow Accessibility to share the screen safely"
            case .noBounds: return "Screen paused: password field focused"
            case .focusedUnknown: return "Screen paused: checking focused field for passwords"
            case .webFieldUnknown: return "Screen paused: checking web page for password fields"
            case .webPageHidden: return "Screen paused: browser page hidden from Accessibility"
            case .webPageTooLarge: return "Screen paused: page too large to verify password fields"
            }
        }
    }

    enum Scope: Equatable {
        case screen(frontPid: pid_t?)
        case app(pid_t)
    }

    enum FocusedField: Equatable {
        case none
        case secure(CGRect)
        case noBounds
        case unknown
        case noAccess
        case hiddenPage
        case webArea(pid: pid_t)
    }

    enum AXRead<T> {
        case value(T)
        case absent
        case failed(AXError)

        init(_ err: AXError, _ value: T?) {
            switch err {
            case .success:
                self = value.map { .value($0) } ?? .failed(.failure)
            case .noValue, .attributeUnsupported:
                self = .absent
            default:
                self = .failed(err)
            }
        }
    }

    struct ScanResult {
        let rects: [CGRect]
        let capped: Bool
    }

    static let messagingTimeoutSec: Float = DesktopSafety.axMessagingTimeoutSec
    static let maxScanNodes: Int = 1500
    static let maxScanDurationSec: TimeInterval = 0.30
    static let scanTTLSec: TimeInterval = 0.50

    // Injectable seams for pure unit testing
    var isTrustedProvider: () -> Bool = { AXIsProcessTrusted() }
    var focusedProbeProvider: (Scope) -> FocusedField = { SecureFieldMask.probeFocused($0) }
    var windowScanProvider: (pid_t) -> ScanResult = { SecureFieldMask.scanVisibleSecureFields(pid: $0) }
    var nowProvider: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }

    private let lock = NSLock()
    private var cachedScan: (pid: pid_t, at: TimeInterval, result: ScanResult)?
    private var scanInFlight = false
    private let ciContext = CIContext(options: [.cacheIntermediates: false])

    // MARK: - Pure Classification Logic (Unit-Tested)

    static func classify<E>(
        focus: AXRead<E>,
        role: (E) -> AXRead<String>,
        subrole: (E) -> AXRead<String>,
        frame: (E) -> AXRead<CGRect>,
        childCount: ((E) -> AXRead<Int>)? = nil,
        webAreaPid: pid_t = 0
    ) -> FocusedField {
        func mapError(_ e: AXError) -> FocusedField {
            return e == .apiDisabled ? .noAccess : .unknown
        }

        let element: E
        switch focus {
        case .value(let e): element = e
        case .absent: return .none
        case .failed(let e): return mapError(e)
        }

        let roleName: String
        switch role(element) {
        case .value(let r): roleName = r
        case .absent: roleName = ""
        case .failed(let e): return mapError(e)
        }

        let subroleName: String
        switch subrole(element) {
        case .value(let s): subroleName = s
        case .absent: subroleName = ""
        case .failed(let e): return mapError(e)
        }

        if DesktopSafety.isSecureRole(role: roleName, subrole: subroleName) {
            switch frame(element) {
            case .value(let rect):
                let valid = rect.origin.x.isFinite && rect.origin.y.isFinite
                    && rect.size.width.isFinite && rect.size.height.isFinite
                    && rect.size.width > 0 && rect.size.height > 0
                return valid ? .secure(rect) : .noBounds
            case .absent:
                return .noBounds
            case .failed(let e):
                return e == .apiDisabled ? .noAccess : .noBounds
            }
        }

        if roleName == "AXWebArea" {
            if let countFn = childCount {
                switch countFn(element) {
                case .value(let n) where n == 0:
                    return .hiddenPage
                case .failed(let e):
                    return mapError(e)
                default:
                    break
                }
            }
            return .webArea(pid: webAreaPid)
        }

        return .none
    }

    // MARK: - Per-Frame Verdict

    func verdict(for scope: Scope) -> Verdict {
        guard isTrustedProvider() else { return .hold(.noAccess) }

        var rects: [CGRect] = []
        var webAreaFallbackPid: pid_t? = nil

        switch focusedProbeProvider(scope) {
        case .none:
            break
        case .secure(let rect):
            rects.append(rect)
        case .noBounds:
            return .hold(.noBounds)
        case .unknown:
            return .hold(.focusedUnknown)
        case .noAccess:
            return .hold(.noAccess)
        case .hiddenPage:
            return .hold(.webPageHidden)
        case .webArea(let webPid):
            webAreaFallbackPid = webPid > 0 ? webPid : nil
        }

        let targetPid: pid_t?
        switch scope {
        case .screen(let frontPid): targetPid = frontPid ?? webAreaFallbackPid
        case .app(let pid): targetPid = pid
        }

        guard let pid = targetPid, pid > 0 else {
            return webAreaFallbackPid != nil ? .hold(.webFieldUnknown) : .mask(rects)
        }

        let now = nowProvider()
        lock.lock()
        let cached = (cachedScan?.pid == pid) ? cachedScan : nil
        let isFresh = cached != nil && (now - cached!.at) < Self.scanTTLSec
        let shouldStartScan = !scanInFlight && !isFresh
        if shouldStartScan { scanInFlight = true }
        lock.unlock()

        if shouldStartScan {
            DispatchQueue.global(qos: .utility).async { [weak self] in
                guard let self = self else { return }
                let scan = self.windowScanProvider(pid)
                self.lock.lock()
                self.cachedScan = (pid: pid, at: self.nowProvider(), result: scan)
                self.scanInFlight = false
                self.lock.unlock()
            }
        }

        // For AXWebArea where the browser didn't report a sub-field focus, fail closed
        // until a fresh clean scan confirms no unmasked password fields exist.
        if webAreaFallbackPid != nil {
            guard let cached = cached, isFresh else {
                return .hold(.webFieldUnknown)
            }
            if cached.result.capped {
                return .hold(.webPageTooLarge)
            }
            rects.append(contentsOf: cached.result.rects)
            return .mask(rects)
        }

        if let cached = cached {
            rects.append(contentsOf: cached.result.rects)
        }
        return .mask(rects)
    }

    // MARK: - Pre-JPEG Bitmap Redaction (CoreImage)

    /// Paint solid black pixels over every Quartz global-point rect inside `cgImage`
    /// BEFORE JPEG encoding. Returns the original image untouched if `rects` is empty.
    func blackout(
        cgImage: CGImage,
        displayBounds: CGRect,
        rects: [CGRect],
        padding: CGFloat = 2.0
    ) -> CGImage? {
        let normalized = DesktopSafety.normalizeRects(rects, padding: padding, within: displayBounds)
        guard !normalized.isEmpty else { return cgImage }

        let imgW = CGFloat(cgImage.width)
        let imgH = CGFloat(cgImage.height)
        guard imgW > 0, imgH > 0, displayBounds.width > 0, displayBounds.height > 0 else {
            return nil
        }

        let scaleX = imgW / displayBounds.width
        let scaleY = imgH / displayBounds.height
        let black = CIImage(color: CIColor.black)
        var composed = CIImage(cgImage: cgImage)

        for qRect in normalized {
            // Convert Quartz global points (top-left Y-down) to CoreImage pixels (bottom-left Y-up).
            let px = (qRect.origin.x - displayBounds.origin.x) * scaleX
            let pw = qRect.size.width * scaleX
            let ph = qRect.size.height * scaleY
            let pyTop = (qRect.origin.y - displayBounds.origin.y) * scaleY
            let pyBottom = imgH - (pyTop + ph)
            let ciRect = CGRect(x: px, y: pyBottom, width: pw, height: ph).integral
            guard !ciRect.isEmpty else { continue }
            composed = black.cropped(to: ciRect).composited(over: composed)
        }

        return ciContext.createCGImage(composed, from: CGRect(x: 0, y: 0, width: imgW, height: imgH))
    }

    // MARK: - Live AX Probing

    private static func probeFocused(_ scope: Scope) -> FocusedField {
        let appElement: AXUIElement
        let appPid: pid_t

        switch scope {
        case .app(let pid):
            guard pid > 0 else { return .unknown }
            appPid = pid
            appElement = AXUIElementCreateApplication(pid)
        case .screen(let frontPid):
            let resolvedPid = frontPid ?? NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
            guard resolvedPid > 0 else { return .none }
            appPid = resolvedPid
            appElement = AXUIElementCreateApplication(resolvedPid)
        }

        AXUIElementSetMessagingTimeout(appElement, messagingTimeoutSec)

        var focusedRef: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedRef)
        let focusRead = AXRead<AXUIElement>(err, focusedRef.map { $0 as! AXUIElement })

        let initial = classify(
            focus: focusRead,
            role: readRole,
            subrole: readSubrole,
            frame: readFrame,
            childCount: readChildCount,
            webAreaPid: appPid
        )

        // If focus landed on AXWebArea, probe deeper via AXFocusedUIElement on the web area
        // and caret text marker before falling back to page scan.
        if case .webArea = initial, case .value(let webArea) = focusRead {
            if let resolved = probeWebAreaFocus(webArea, appPid: appPid) {
                return resolved
            }
        }
        return initial
    }

    private static func probeWebAreaFocus(_ webArea: AXUIElement, appPid: pid_t) -> FocusedField? {
        AXUIElementSetMessagingTimeout(webArea, messagingTimeoutSec)

        var innerRef: CFTypeRef?
        let innerErr = AXUIElementCopyAttributeValue(webArea, kAXFocusedUIElementAttribute as CFString, &innerRef)
        if innerErr == .success, let obj = innerRef {
            let inner = obj as! AXUIElement
            if !CFEqual(inner, webArea) {
                return classify(
                    focus: .value(inner),
                    role: readRole,
                    subrole: readSubrole,
                    frame: readFrame,
                    childCount: nil,
                    webAreaPid: appPid
                )
            }
        }

        // Caret probe (Safari / WebKit / Chromium AXSelectedTextMarkerRange)
        var markerRangeRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(webArea, "AXSelectedTextMarkerRange" as CFString, &markerRangeRef) == .success,
           let rangeObj = markerRangeRef {
            var startMarkerRef: CFTypeRef?
            if AXUIElementCopyParameterizedAttributeValue(
                webArea,
                "AXStartTextMarkerForTextMarkerRange" as CFString,
                rangeObj,
                &startMarkerRef
            ) == .success, let startMarker = startMarkerRef {
                var elemRef: CFTypeRef?
                if AXUIElementCopyParameterizedAttributeValue(
                    webArea,
                    "AXUIElementForTextMarker" as CFString,
                    startMarker,
                    &elemRef
                ) == .success, let obj = elemRef {
                    var cursor: AXUIElement? = (obj as! AXUIElement)
                    for _ in 0..<4 {
                        guard let cur = cursor else { break }
                        let c = classify(
                            focus: .value(cur),
                            role: readRole,
                            subrole: readSubrole,
                            frame: readFrame,
                            childCount: nil,
                            webAreaPid: appPid
                        )
                        if case .secure = c { return c }
                        if case .noBounds = c { return c }
                        var parentRef: CFTypeRef?
                        if AXUIElementCopyAttributeValue(cur, kAXParentAttribute as CFString, &parentRef) == .success,
                           let p = parentRef {
                            cursor = (p as! AXUIElement)
                        } else {
                            break
                        }
                    }
                }
            }
        }

        return nil
    }

    private static func scanVisibleSecureFields(pid: pid_t) -> ScanResult {
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, messagingTimeoutSec)

        var winsRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
              let windows = winsRef as? [AXUIElement], !windows.isEmpty else {
            return ScanResult(rects: [], capped: false)
        }

        var rects: [CGRect] = []
        var stack: [AXUIElement] = Array(windows.reversed())
        var visited = 0
        let deadline = ProcessInfo.processInfo.systemUptime + maxScanDurationSec
        var capped = false

        while let el = stack.popLast() {
            visited += 1
            if visited > maxScanNodes || ProcessInfo.processInfo.systemUptime > deadline {
                capped = true
                break
            }
            AXUIElementSetMessagingTimeout(el, messagingTimeoutSec)
            let r = readRole(el)
            let s = readSubrole(el)
            if case .value(let roleStr) = r {
                let subStr: String
                if case .value(let sv) = s { subStr = sv } else { subStr = "" }
                if DesktopSafety.isSecureRole(role: roleStr, subrole: subStr) {
                    if case .value(let rect) = readFrame(el),
                       rect.origin.x.isFinite, rect.origin.y.isFinite,
                       rect.size.width > 0, rect.size.height > 0 {
                        rects.append(rect)
                    }
                    continue
                }
            }
            var childrenRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
               let children = childrenRef as? [AXUIElement], !children.isEmpty {
                for child in children.reversed() {
                    stack.append(child)
                }
            }
        }

        return ScanResult(rects: rects, capped: capped)
    }

    private static func readRole(_ el: AXUIElement) -> AXRead<String> {
        AXUIElementSetMessagingTimeout(el, messagingTimeoutSec)
        var ref: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &ref)
        return AXRead(err, ref as? String)
    }

    private static func readSubrole(_ el: AXUIElement) -> AXRead<String> {
        AXUIElementSetMessagingTimeout(el, messagingTimeoutSec)
        var ref: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(el, kAXSubroleAttribute as CFString, &ref)
        return AXRead(err, ref as? String)
    }

    private static func readChildCount(_ el: AXUIElement) -> AXRead<Int> {
        AXUIElementSetMessagingTimeout(el, messagingTimeoutSec)
        var count: CFIndex = 0
        let err = AXUIElementGetAttributeValueCount(el, kAXChildrenAttribute as CFString, &count)
        return AXRead(err, err == .success ? Int(count) : nil)
    }

    private static func readFrame(_ el: AXUIElement) -> AXRead<CGRect> {
        AXUIElementSetMessagingTimeout(el, messagingTimeoutSec)
        var posRef: CFTypeRef?
        let posErr = AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef)
        guard posErr == .success, let posVal = posRef else { return AXRead(posErr, nil) }

        var sizeRef: CFTypeRef?
        let sizeErr = AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef)
        guard sizeErr == .success, let sizeVal = sizeRef else { return AXRead(sizeErr, nil) }

        var origin = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(posVal as! AXValue, .cgPoint, &origin),
              AXValueGetValue(sizeVal as! AXValue, .cgSize, &size) else {
            return .failed(.failure)
        }
        return .value(CGRect(origin: origin, size: size))
    }
}

// MARK: - Crash-Safe AXManualAccessibility Tracker (Chromium / Electron)

final class ManualAXTracker {
    static let shared = ManualAXTracker()

    private let lock = NSLock()
    private var active: Set<DesktopSafety.ProcessIdentity> = []

    private var storeURL: URL {
        let fm = FileManager.default
        let appSupport = (try? fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
        let dir = appSupport.appendingPathComponent("Digby", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("manual-ax-pids.json")
    }

    /// Enable `AXManualAccessibility` on a Chromium/Electron process and persist its
    /// BSD ProcessIdentity so a crash/SIGKILL cleans it up on next launch.
    func enable(for pid: pid_t) {
        guard let identity = DesktopSafety.ProcessIdentity.capture(pid: pid) else { return }
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, DesktopSafety.axMessagingTimeoutSec)
        let err = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        guard err == .success else { return }
        lock.lock()
        active.insert(identity)
        persistLocked()
        lock.unlock()
    }

    /// Restore `AXManualAccessibility = false` for all processes tracked in this session.
    func restoreAll() {
        lock.lock()
        let items = active
        active.removeAll()
        persistLocked()
        lock.unlock()
        for identity in items {
            restore(identity)
        }
    }

    /// Called at app launch to revert any `AXManualAccessibility` flips left behind by a crash.
    func restoreAfterCrash() {
        guard let data = try? Data(contentsOf: storeURL),
              let saved = try? JSONDecoder().decode([DesktopSafety.ProcessIdentity].self, from: data) else {
            return
        }
        for identity in saved {
            restore(identity)
        }
        try? FileManager.default.removeItem(at: storeURL)
    }

    private func restore(_ identity: DesktopSafety.ProcessIdentity) {
        guard identity.isAliveAndSameProcess() else { return }
        let appEl = AXUIElementCreateApplication(identity.pid)
        AXUIElementSetMessagingTimeout(appEl, DesktopSafety.axMessagingTimeoutSec)
        _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanFalse)
    }

    private func persistLocked() {
        let url = storeURL
        if active.isEmpty {
            try? FileManager.default.removeItem(at: url)
            return
        }
        if let data = try? JSONEncoder().encode(Array(active)) {
            try? data.write(to: url, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        }
    }
}
