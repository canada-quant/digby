import Cocoa
import CoreGraphics
import Foundation

// ── Full-Display Click-Through Guidance, Annotation & Agent Cursor Overlay ───
// Transparent overlay NSWindow at `.screenSaver - 1` (`ignoresMouseEvents = true`
// by default, zero idle overhead when empty):
//   - Renders animated high-contrast Agent Cursor (black arrow + white outline)
//     with click ripples during Drive mode.
//   - Renders Guidance marks: curved cyan arrows, double-stroke circles/boxes,
//     numbered step badges, tickable checklists, Set-of-Mark AX number badges
//     (`show_numbers`), and anti-spoofed "Digby" note cards (links stripped,
//     never drawn over AXSecureTextField).
//   - 8 Hz window tracking (`CGWindowListCopyWindowInfo`): annotations anchored
//     to a `windowId` follow moving windows and vanish when their window closes.
//   - Smart stroke-only click-through: installs hover monitor ONLY while marks
//     exist; flips `ignoresMouseEvents` ONLY on mark borders or hover `×` close
//     buttons so box interiors stay 100% click-through.

struct ScreenAnnotation: Identifiable {
    enum Kind: String {
        case box
        case circle
        case arrow
        case step
        case label
        case checklist
        case note
        case numberBadge
    }

    struct ChecklistItem {
        var text: String
        var done: Bool
    }

    let id: String
    let kind: Kind
    /// Quartz top-left global screen coordinates
    var rect: CGRect
    var endPoint: CGPoint?
    var text: String?
    var stepNumber: Int?
    var checklist: [ChecklistItem]
    var accentColor: NSColor
    var windowId: CGWindowID?
    var anchorWindowOrigin: CGPoint?
    var expiresAt: TimeInterval?

    init(
        id: String = UUID().uuidString,
        kind: Kind,
        rect: CGRect,
        endPoint: CGPoint? = nil,
        text: String? = nil,
        stepNumber: Int? = nil,
        checklist: [ChecklistItem] = [],
        accentColor: NSColor = NSColor(calibratedRed: 0.16, green: 0.78, blue: 0.96, alpha: 1.0),
        windowId: CGWindowID? = nil,
        anchorWindowOrigin: CGPoint? = nil,
        ttlSeconds: TimeInterval? = nil
    ) {
        self.id = id
        self.kind = kind
        self.rect = rect
        self.endPoint = endPoint
        self.text = Self.stripLinksIfNeeded(text, kind: kind)
        self.stepNumber = stepNumber
        self.checklist = checklist
        self.accentColor = accentColor
        self.windowId = windowId
        self.anchorWindowOrigin = anchorWindowOrigin
        self.expiresAt = ttlSeconds.map { ProcessInfo.processInfo.systemUptime + $0 }
    }

    /// Anti-spoofing: strip markdown/raw URLs from drawn note/label text.
    private static func stripLinksIfNeeded(_ raw: String?, kind: Kind) -> String? {
        guard let raw = raw else { return nil }
        let cleaned = raw
            .replacingOccurrences(of: #"\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]+\)"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"https?://\S+"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? nil : cleaned
    }
}

final class AnnotationOverlayController {
    static let shared = AnnotationOverlayController()

    private struct DisplayOverlay {
        let displayId: CGDirectDisplayID
        let window: NSWindow
        let canvas: AnnotationCanvasView
        var quartzFrame: CGRect
    }

    private var displayOverlays: [CGDirectDisplayID: DisplayOverlay] = [:]
    private var screenParamsObserver: NSObjectProtocol?
    private var marks: [ScreenAnnotation] = []
    private var numberBadges: [AnnotationLayout.NumberBadgeCandidate] = []
    private var agentCursorPoint: CGPoint? = nil
    private var clickRipplePoint: CGPoint? = nil
    private var clickRippleAt: TimeInterval = 0
    private var trackingTimer: Timer?
    private var hoverMonitor: Any?
    private var hoveredMarkId: String? = nil

    private init() {}

    /// Current Set-of-Mark numbered controls so voice commands ("click number 3")
    /// resolve directly to the overlaid AX target.
    func badge(forNumber num: Int) -> AnnotationLayout.NumberBadgeCandidate? {
        return numberBadges.first(where: { $0.id == num })
    }

    // MARK: - Public Mutation API

    func addMark(_ mark: ScreenAnnotation) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            // Never draw an annotation over a focused password field.
            if case .mask(let secureRects) = SecureFieldMask.shared.verdict(for: .screen(frontPid: nil)) {
                for sr in secureRects where sr.intersects(mark.rect) {
                    return
                }
            }
            self.marks.removeAll { $0.id == mark.id }
            self.marks.append(mark)
            self.syncWindowState()
        }
    }

    func removeMark(id: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.marks.removeAll { $0.id == id }
            self.syncWindowState()
        }
    }

    func checkChecklistItem(markId: String, itemIndex: Int, done: Bool = true) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let idx = self.marks.firstIndex(where: { $0.id == markId }),
                  itemIndex >= 0, itemIndex < self.marks[idx].checklist.count else { return }
            self.marks[idx].checklist[itemIndex].done = done
            self.syncWindowState()
        }
    }

    func showNumbers(from elements: [AccessibilityEngine.AXElementDTO], ttlSeconds: TimeInterval = 14.0) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            var candidates: [AnnotationLayout.NumberBadgeCandidate] = []
            var nextNum = 1
            for el in elements where !el.secure {
                let c = CGPoint(x: el.frame.midX, y: el.frame.midY)
                let label = el.title ?? el.description ?? el.role
                candidates.append(AnnotationLayout.NumberBadgeCandidate(
                    id: nextNum,
                    label: label,
                    center: c,
                    frame: el.frame
                ))
                nextNum += 1
            }
            let filtered = AnnotationLayout.filterNumberBadges(candidates)
            self.numberBadges = filtered
            self.marks.removeAll { $0.kind == .numberBadge }
            for b in filtered {
                self.marks.append(ScreenAnnotation(
                    id: "som-\(b.id)",
                    kind: .numberBadge,
                    rect: CGRect(x: b.center.x - 14, y: b.center.y - 11, width: 28, height: 22),
                    text: "\(b.id)",
                    stepNumber: b.id,
                    accentColor: NSColor(calibratedRed: 0.08, green: 0.65, blue: 0.98, alpha: 1.0),
                    ttlSeconds: ttlSeconds
                ))
            }
            self.syncWindowState()
        }
    }

    func updateAgentCursor(quartzPoint: CGPoint?, clicked: Bool = false) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.agentCursorPoint = quartzPoint
            if clicked, let pt = quartzPoint {
                self.clickRipplePoint = pt
                self.clickRippleAt = ProcessInfo.processInfo.systemUptime
            }
            self.syncWindowState()
        }
    }

    func clearAll() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.marks.removeAll()
            self.numberBadges.removeAll()
            self.agentCursorPoint = nil
            self.clickRipplePoint = nil
            self.hoveredMarkId = nil
            self.syncWindowState()
        }
    }

    // MARK: - Window Lifecycle, 8 Hz Tracking & Smart Click-Through

    private func syncWindowState() {
        let now = ProcessInfo.processInfo.systemUptime
        marks.removeAll { m in
            if let exp = m.expiresAt, exp <= now { return true }
            return false
        }
        if clickRipplePoint != nil && (now - clickRippleAt) > 0.45 {
            clickRipplePoint = nil
        }

        let hasContent = !marks.isEmpty || agentCursorPoint != nil || clickRipplePoint != nil
        guard hasContent else {
            teardownWindow()
            return
        }

        ensureWindows()
        let rippleProg = clickRipplePoint != nil ? min(1.0, (now - clickRippleAt) / 0.45) : 0
        for overlay in displayOverlays.values {
            overlay.canvas.renderState(
                quartzOrigin: overlay.quartzFrame.origin,
                marks: marks,
                hoveredId: hoveredMarkId,
                agentCursor: agentCursorPoint,
                ripplePoint: clickRipplePoint,
                rippleProgress: rippleProg
            )
        }

        if trackingTimer == nil {
            // 8 Hz window-frame tracker + TTL/ripple expiry (runs ONLY while overlay has content!)
            trackingTimer = Timer.scheduledTimer(withTimeInterval: 0.125, repeats: true) { [weak self] _ in
                self?.tickWindowTracker()
            }
        }
        if hoverMonitor == nil && !marks.isEmpty {
            hoverMonitor = NSEvent.addGlobalMonitorForEvents(matching: .mouseMoved) { [weak self] _ in
                self?.updateHoverHitTest()
            }
        }
    }

    private func ensureWindows() {
        let screens = NSScreen.screens
        guard !screens.isEmpty else { return }
        if screenParamsObserver == nil {
            screenParamsObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.syncWindowState()
            }
        }

        let primaryHeight = screens.first?.frame.height ?? (NSScreen.main?.frame.height ?? 900)
        var activeIds = Set<CGDirectDisplayID>()

        for screen in screens {
            let did: CGDirectDisplayID
            if let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
                did = CGDirectDisplayID(num.uint32Value)
            } else {
                did = CGMainDisplayID()
            }
            activeIds.insert(did)
            let qFrame = CGRect(
                x: screen.frame.origin.x,
                y: primaryHeight - (screen.frame.origin.y + screen.frame.height),
                width: screen.frame.width,
                height: screen.frame.height
            )

            if var existing = displayOverlays[did] {
                if existing.window.frame != screen.frame {
                    existing.window.setFrame(screen.frame, display: false)
                }
                existing.quartzFrame = qFrame
                displayOverlays[did] = existing
                existing.window.orderFrontRegardless()
                continue
            }

            let win = NSWindow(
                contentRect: screen.frame,
                styleMask: [.borderless],
                backing: .buffered,
                defer: false
            )
            win.isOpaque = false
            win.backgroundColor = .clear
            win.hasShadow = false
            win.level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue - 1)
            win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
            win.ignoresMouseEvents = true
            win.sharingType = .none

            let view = AnnotationCanvasView(frame: NSRect(origin: .zero, size: screen.frame.size))
            view.autoresizingMask = [.width, .height]
            view.onDismissMark = { [weak self] id in
                self?.removeMark(id: id)
            }
            win.contentView = view
            win.orderFrontRegardless()

            displayOverlays[did] = DisplayOverlay(displayId: did, window: win, canvas: view, quartzFrame: qFrame)
        }

        // Clean up windows for disconnected displays
        for (did, overlay) in displayOverlays where !activeIds.contains(did) {
            overlay.window.orderOut(nil)
            displayOverlays.removeValue(forKey: did)
        }
    }

    private func teardownWindow() {
        trackingTimer?.invalidate()
        trackingTimer = nil
        if let mon = hoverMonitor {
            NSEvent.removeMonitor(mon)
            hoverMonitor = nil
        }
        if let obs = screenParamsObserver {
            NotificationCenter.default.removeObserver(obs)
            screenParamsObserver = nil
        }
        for overlay in displayOverlays.values {
            overlay.window.orderOut(nil)
        }
        displayOverlays.removeAll()
    }

    private func tickWindowTracker() {
        let trackedIds = Set(marks.compactMap { $0.windowId })
        if !trackedIds.isEmpty {
            let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
            var liveOrigins: [CGWindowID: CGPoint] = [:]
            for w in list {
                if let num = w[kCGWindowNumber as String] as? NSNumber,
                   let b = w[kCGWindowBounds as String] as? NSDictionary,
                   let rect = CGRect(dictionaryRepresentation: b) {
                    let wid = CGWindowID(num.uint32Value)
                    if trackedIds.contains(wid) {
                        liveOrigins[wid] = rect.origin
                    }
                }
            }
            var updated: [ScreenAnnotation] = []
            for var mark in marks {
                if let wid = mark.windowId {
                    guard let liveOrigin = liveOrigins[wid] else {
                        continue // Window closed — auto-dismiss mark!
                    }
                    if let prevOrigin = mark.anchorWindowOrigin, prevOrigin != liveOrigin {
                        let dx = liveOrigin.x - prevOrigin.x
                        let dy = liveOrigin.y - prevOrigin.y
                        mark.rect = mark.rect.offsetBy(dx: dx, dy: dy)
                        if let ep = mark.endPoint {
                            mark.endPoint = CGPoint(x: ep.x + dx, y: ep.y + dy)
                        }
                        mark.anchorWindowOrigin = liveOrigin
                    }
                }
                updated.append(mark)
            }
            marks = updated
        }
        syncWindowState()
    }

    private func updateHoverHitTest() {
        guard !displayOverlays.isEmpty else { return }
        let quartzPt = CGEvent(source: nil)?.location ?? .zero
        var hitId: String? = nil
        for mark in marks where mark.kind != .numberBadge {
            let closeRect = CGRect(x: mark.rect.minX - 10, y: mark.rect.minY - 10, width: 22, height: 22)
            if closeRect.contains(quartzPt) || AnnotationLayout.pointHitsStrokeBand(quartzPt, rect: mark.rect, strokeWidth: 12.0) {
                hitId = mark.id
                break
            }
        }
        let changed = (hitId != hoveredMarkId)
        hoveredMarkId = hitId
        // Flip click-through ONLY on the display containing the hovered dismissable border or × button!
        for overlay in displayOverlays.values {
            let onThisDisplay = overlay.quartzFrame.contains(quartzPt)
            overlay.window.ignoresMouseEvents = !(hitId != nil && onThisDisplay)
        }
        if changed {
            syncWindowState()
        }
    }
}

private final class AnnotationCanvasView: NSView {
    var onDismissMark: ((String) -> Void)?

    private var quartzOrigin: CGPoint = .zero
    private var marks: [ScreenAnnotation] = []
    private var hoveredId: String? = nil
    private var agentCursor: CGPoint? = nil
    private var ripplePoint: CGPoint? = nil
    private var rippleProgress: Double = 0

    override var isFlipped: Bool { true } // Top-left Y-down matching Quartz global coordinates!

    func renderState(
        quartzOrigin: CGPoint,
        marks: [ScreenAnnotation],
        hoveredId: String?,
        agentCursor: CGPoint?,
        ripplePoint: CGPoint?,
        rippleProgress: Double
    ) {
        self.quartzOrigin = quartzOrigin
        self.marks = marks
        self.hoveredId = hoveredId
        self.agentCursor = agentCursor
        self.ripplePoint = ripplePoint
        self.rippleProgress = rippleProgress
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {
        let localPt = convert(event.locationInWindow, from: nil)
        let pt = CGPoint(x: localPt.x + quartzOrigin.x, y: localPt.y + quartzOrigin.y)
        for mark in marks where mark.kind != .numberBadge {
            let closeRect = CGRect(x: mark.rect.minX - 10, y: mark.rect.minY - 10, width: 22, height: 22)
            if closeRect.contains(pt) {
                onDismissMark?(mark.id)
                return
            }
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)
        ctx.saveGState()
        ctx.translateBy(x: -quartzOrigin.x, y: -quartzOrigin.y)
        let screenQuartzBounds = CGRect(origin: quartzOrigin, size: bounds.size)

        var reserved: [CGRect] = []

        for mark in marks {
            drawMark(mark, in: ctx, screenBounds: screenQuartzBounds, reserved: &reserved)
        }

        if let rp = ripplePoint, screenQuartzBounds.insetBy(dx: -40, dy: -40).contains(rp) {
            let radius = CGFloat(8.0 + 26.0 * rippleProgress)
            let alpha = CGFloat(max(0.0, 0.85 * (1.0 - rippleProgress)))
            ctx.setStrokeColor(NSColor(calibratedRed: 0.16, green: 0.78, blue: 0.96, alpha: alpha).cgColor)
            ctx.setLineWidth(2.5)
            ctx.strokeEllipse(in: CGRect(x: rp.x - radius, y: rp.y - radius, width: radius * 2, height: radius * 2))
        }

        if let cp = agentCursor, screenQuartzBounds.insetBy(dx: -40, dy: -40).contains(cp) {
            drawAgentCursor(at: cp, in: ctx)
        }
        ctx.restoreGState()
    }

    private func drawMark(_ mark: ScreenAnnotation, in ctx: CGContext, screenBounds: CGRect, reserved: inout [CGRect]) {
        let haloColor = NSColor.black.withAlphaComponent(0.68).cgColor
        let accent = mark.accentColor.cgColor

        switch mark.kind {
        case .box:
            let path = CGPath(roundedRect: mark.rect, cornerWidth: 8, cornerHeight: 8, transform: nil)
            ctx.addPath(path); ctx.setStrokeColor(haloColor); ctx.setLineWidth(5.0); ctx.strokePath()
            ctx.addPath(path); ctx.setStrokeColor(accent); ctx.setLineWidth(2.5); ctx.strokePath()
            reserved.append(mark.rect)

        case .circle:
            ctx.setStrokeColor(haloColor); ctx.setLineWidth(5.0); ctx.strokeEllipse(in: mark.rect)
            ctx.setStrokeColor(accent); ctx.setLineWidth(2.6); ctx.strokeEllipse(in: mark.rect)
            reserved.append(mark.rect)

        case .arrow:
            let start = mark.rect.origin
            let end = mark.endPoint ?? CGPoint(x: mark.rect.maxX, y: mark.rect.maxY)
            let mid = CGPoint(x: (start.x + end.x) / 2.0, y: min(start.y, end.y) - 24.0)
            for (color, width) in [(haloColor, CGFloat(5.5)), (accent, CGFloat(3.0))] {
                ctx.beginPath()
                ctx.move(to: start)
                ctx.addQuadCurve(to: end, control: mid)
                ctx.setStrokeColor(color)
                ctx.setLineWidth(width)
                ctx.setLineCap(.round)
                ctx.strokePath()
            }
            // Arrowhead
            let angle = atan2(end.y - mid.y, end.x - mid.x)
            let headLen: CGFloat = 12.0
            let left = CGPoint(x: end.x - headLen * cos(angle - 0.5), y: end.y - headLen * sin(angle - 0.5))
            let right = CGPoint(x: end.x - headLen * cos(angle + 0.5), y: end.y - headLen * sin(angle + 0.5))
            ctx.beginPath(); ctx.move(to: left); ctx.addLine(to: end); ctx.addLine(to: right)
            ctx.setStrokeColor(accent); ctx.setLineWidth(3.0); ctx.strokePath()

        case .step:
            let badgeRect = CGRect(x: mark.rect.minX - 13, y: mark.rect.minY - 13, width: 26, height: 26)
            ctx.setFillColor(accent); ctx.fillEllipse(in: badgeRect)
            ctx.setStrokeColor(NSColor.white.cgColor); ctx.setLineWidth(1.5); ctx.strokeEllipse(in: badgeRect)
            drawText("\(mark.stepNumber ?? 1)", in: badgeRect, font: .systemFont(ofSize: 12, weight: .bold), color: .white, centered: true)
            reserved.append(badgeRect)

        case .numberBadge:
            let bg = CGPath(roundedRect: mark.rect, cornerWidth: 6, cornerHeight: 6, transform: nil)
            ctx.addPath(bg); ctx.setFillColor(NSColor(calibratedWhite: 0.08, alpha: 0.90).cgColor); ctx.fillPath()
            ctx.addPath(bg); ctx.setStrokeColor(accent); ctx.setLineWidth(1.5); ctx.strokePath()
            drawText(mark.text ?? "", in: mark.rect, font: .monospacedDigitSystemFont(ofSize: 11, weight: .bold), color: .white, centered: true)
            reserved.append(mark.rect)

        case .label, .note:
            let title = mark.text ?? ""
            let isNote = (mark.kind == .note)
            let w = min(320.0, max(120.0, CGFloat(title.count) * 7.2 + 28.0))
            let h: CGFloat = isNote ? 54.0 : 30.0
            let box = AnnotationLayout.placeCallout(around: mark.rect, size: CGSize(width: w, height: h), reserved: reserved, within: screenBounds)
            let path = CGPath(roundedRect: box, cornerWidth: 10, cornerHeight: 10, transform: nil)
            ctx.addPath(path); ctx.setFillColor(NSColor(calibratedWhite: 0.09, alpha: 0.92).cgColor); ctx.fillPath()
            ctx.addPath(path); ctx.setStrokeColor(accent); ctx.setLineWidth(1.2); ctx.strokePath()
            if isNote {
                drawText("Digby", in: CGRect(x: box.minX + 10, y: box.minY + 5, width: box.width - 20, height: 14), font: .systemFont(ofSize: 10, weight: .semibold), color: mark.accentColor, centered: false)
                drawText(title, in: CGRect(x: box.minX + 10, y: box.minY + 21, width: box.width - 20, height: 26), font: .systemFont(ofSize: 12, weight: .medium), color: .white, centered: false)
            } else {
                drawText(title, in: box.insetBy(dx: 10, dy: 6), font: .systemFont(ofSize: 12, weight: .medium), color: .white, centered: false)
            }
            reserved.append(box)

        case .checklist:
            let rowH: CGFloat = 22.0
            let h = CGFloat(max(1, mark.checklist.count)) * rowH + 34.0
            let box = CGRect(x: mark.rect.origin.x, y: mark.rect.origin.y, width: max(220, mark.rect.width), height: h)
            let path = CGPath(roundedRect: box, cornerWidth: 12, cornerHeight: 12, transform: nil)
            ctx.addPath(path); ctx.setFillColor(NSColor(calibratedWhite: 0.09, alpha: 0.92).cgColor); ctx.fillPath()
            ctx.addPath(path); ctx.setStrokeColor(accent); ctx.setLineWidth(1.2); ctx.strokePath()
            drawText(mark.text ?? "Digby Guide", in: CGRect(x: box.minX + 12, y: box.minY + 8, width: box.width - 24, height: 16), font: .systemFont(ofSize: 11.5, weight: .semibold), color: mark.accentColor, centered: false)
            for (i, item) in mark.checklist.enumerated() {
                let prefix = item.done ? "✓ " : "○ "
                let color: NSColor = item.done ? .systemGreen : .white
                drawText(prefix + item.text, in: CGRect(x: box.minX + 12, y: box.minY + 28 + CGFloat(i) * rowH, width: box.width - 24, height: rowH), font: .systemFont(ofSize: 12, weight: .regular), color: color, centered: false)
            }
            reserved.append(box)
        }

        // Hover-to-dismiss close × pill in top-left of hovered annotation
        if hoveredId == mark.id && mark.kind != .numberBadge {
            let xRect = CGRect(x: mark.rect.minX - 9, y: mark.rect.minY - 9, width: 18, height: 18)
            ctx.setFillColor(NSColor(calibratedWhite: 0.12, alpha: 0.95).cgColor)
            ctx.fillEllipse(in: xRect)
            ctx.setStrokeColor(NSColor.white.withAlphaComponent(0.6).cgColor)
            ctx.setLineWidth(1.0)
            ctx.strokeEllipse(in: xRect)
            drawText("×", in: xRect, font: .systemFont(ofSize: 11, weight: .bold), color: .white, centered: true)
        }
    }

    private func drawAgentCursor(at pt: CGPoint, in ctx: CGContext) {
        let arrow = CGMutablePath()
        arrow.move(to: pt)
        arrow.addLine(to: CGPoint(x: pt.x, y: pt.y + 22))
        arrow.addLine(to: CGPoint(x: pt.x + 6, y: pt.y + 17))
        arrow.addLine(to: CGPoint(x: pt.x + 11, y: pt.y + 25))
        arrow.addLine(to: CGPoint(x: pt.x + 14.5, y: pt.y + 23))
        arrow.addLine(to: CGPoint(x: pt.x + 9.5, y: pt.y + 15))
        arrow.addLine(to: CGPoint(x: pt.x + 16.5, y: pt.y + 15))
        arrow.closeSubpath()

        ctx.addPath(arrow)
        ctx.setFillColor(NSColor.black.cgColor)
        ctx.fillPath()
        ctx.addPath(arrow)
        ctx.setStrokeColor(NSColor.white.cgColor)
        ctx.setLineWidth(1.8)
        ctx.strokePath()
    }

    private func drawText(_ text: String, in rect: CGRect, font: NSFont, color: NSColor, centered: Bool) {
        let style = NSMutableParagraphStyle()
        style.alignment = centered ? .center : .left
        style.lineBreakMode = .byTruncatingTail
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: style,
        ]
        (text as NSString).draw(in: rect, withAttributes: attrs)
    }
}
