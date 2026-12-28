import ApplicationServices
import Cocoa
import CoreGraphics
import Foundation

// ── Instant Human Takeover & Double-Esc Kill Switch (.listenOnly CGEventTap) ─
// Installed ONLY while live automation is active (0% idle CPU):
//   - Filters out Digby's own synthetic input via DesktopSafety.eventTag
//     (zero false positives from agent mouse glides or keystrokes).
//   - Double-Esc within 1.0s halts all active automation immediately.
//   - PointerTolerance (sensitive / standard / assistive) detects deliberate
//     human mouse movement, clicks, scrolls, or typing and pauses Drive mode
//     so the user ALWAYS wins control instantaneously.

enum PointerTolerance: String, CaseIterable {
    case sensitive // 2 moves within 0.25s
    case standard  // 3 moves within 0.25s
    case assistive // 3 moves within 0.50s AND >= 48pt straight-line travel

    var requiredMoves: Int {
        switch self {
        case .sensitive: return 2
        case .standard, .assistive: return 3
        }
    }

    var windowSeconds: TimeInterval {
        switch self {
        case .sensitive, .standard: return 0.25
        case .assistive: return 0.50
        }
    }

    var minStraightLineTravelPt: CGFloat {
        switch self {
        case .sensitive, .standard: return 4.0
        case .assistive: return 48.0
        }
    }
}

/// Pure, unit-tested Double-Esc kill-switch state machine.
struct DoubleEscDetector {
    let windowSeconds: TimeInterval
    private var lastEscTime: TimeInterval? = nil

    init(windowSeconds: TimeInterval = 1.0) {
        self.windowSeconds = windowSeconds
    }

    mutating func reset() {
        lastEscTime = nil
    }

    /// Record an Escape keyDown at monotonic timestamp `now`. Returns true on the
    /// second press within `windowSeconds` (and resets the latch).
    mutating func recordEscape(at now: TimeInterval) -> Bool {
        if let prev = lastEscTime, (now - prev) >= 0, (now - prev) <= windowSeconds {
            lastEscTime = nil
            return true
        }
        lastEscTime = now
        return false
    }
}

/// Pure, unit-tested pointer takeover filter respecting PointerTolerance.
struct PointerTakeoverDetector {
    var tolerance: PointerTolerance
    private var samples: [(at: TimeInterval, pt: CGPoint)] = []

    init(tolerance: PointerTolerance = .standard) {
        self.tolerance = tolerance
    }

    mutating func reset() {
        samples.removeAll(keepingCapacity: true)
    }

    mutating func recordMove(to pt: CGPoint, at now: TimeInterval) -> Bool {
        let cutoff = now - tolerance.windowSeconds
        samples.removeAll { $0.at < cutoff }
        if let last = samples.last, hypot(pt.x - last.pt.x, pt.y - last.pt.y) < 1.5 {
            return false
        }
        samples.append((now, pt))
        guard samples.count >= tolerance.requiredMoves, let first = samples.first else {
            return false
        }
        let straight = hypot(pt.x - first.pt.x, pt.y - first.pt.y)
        if straight >= tolerance.minStraightLineTravelPt {
            samples.removeAll(keepingCapacity: true)
            return true
        }
        return false
    }
}

final class TakeoverMonitor {
    static let shared = TakeoverMonitor()

    enum Reason: String {
        case doubleEscape = "Stopped by Double-Esc"
        case humanMouse = "Paused — you moved the mouse"
        case humanClick = "Paused — you clicked"
        case humanKeyboard = "Paused — you pressed a key"
        case humanScroll = "Paused — you scrolled"
    }

    var tolerance: PointerTolerance = .standard {
        didSet {
            lock.lock()
            pointerDetector.tolerance = tolerance
            lock.unlock()
        }
    }

    /// Predicate gating non-Escape human takeover pauses (mouse/click/key/scroll).
    /// When set, human input only triggers `onHumanTakeover` when this returns `true`
    /// (i.e. while Digby is actively driving in Drive mode — NEVER while idle,
    /// listening, in Background mode, or in Guide mode). Double-Esc ALWAYS fires!
    var shouldTriggerHumanTakeover: (() -> Bool)?
    var onSingleEscape: (() -> Void)?
    var onDoubleEscape: (() -> Void)?
    var onHumanTakeover: ((Reason) -> Void)?

    /// Pure policy helper (unit-tested in DigbyPhase7Tests) deciding whether an
    /// active Live session should pause on human pointer/keyboard input.
    static func shouldPauseForHumanInput(
        isLiveTurnActive: Bool,
        liveMode: String,
        isActivelyDriving: Bool
    ) -> Bool {
        if isActivelyDriving { return true }
        return isLiveTurnActive && liveMode.lowercased() == "drive"
    }

    private let lock = NSLock()
    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var isMonitoring = false
    private var escDetector = DoubleEscDetector(windowSeconds: 1.0)
    private var pointerDetector = PointerTakeoverDetector(tolerance: .standard)

    private init() {}

    func start() {
        lock.lock()
        if isMonitoring {
            lock.unlock()
            return
        }
        escDetector.reset()
        pointerDetector.reset()
        lock.unlock()

        let mask: CGEventMask =
            (1 << CGEventType.mouseMoved.rawValue)
            | (1 << CGEventType.leftMouseDown.rawValue)
            | (1 << CGEventType.rightMouseDown.rawValue)
            | (1 << CGEventType.scrollWheel.rawValue)
            | (1 << CGEventType.keyDown.rawValue)

        let refcon = UnsafeMutableRawPointer(Unmanaged.passUnretained(self).toOpaque())
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: { _, type, event, userInfo in
                guard let userInfo = userInfo else { return Unmanaged.passUnretained(event) }
                let monitor = Unmanaged<TakeoverMonitor>.fromOpaque(userInfo).takeUnretainedValue()
                monitor.handleTapEvent(type: type, event: event)
                return Unmanaged.passUnretained(event)
            },
            userInfo: refcon
        ) else {
            return
        }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        lock.lock()
        eventTap = tap
        runLoopSource = source
        isMonitoring = true
        lock.unlock()

        if let source = source {
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        }
        CGEvent.tapEnable(tap: tap, enable: true)
    }

    func stop() {
        lock.lock()
        let tap = eventTap
        let src = runLoopSource
        eventTap = nil
        runLoopSource = nil
        isMonitoring = false
        escDetector.reset()
        pointerDetector.reset()
        lock.unlock()

        if let tap = tap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        if let src = src {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), src, .commonModes)
        }
    }

    private func handleTapEvent(type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            lock.lock()
            let tap = eventTap
            lock.unlock()
            if let tap = tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return
        }

        // Exact isolation: NEVER trip on Digby's own tagged synthetic events!
        if DesktopSafety.isDigbySyntheticEvent(event) {
            return
        }

        let now = ProcessInfo.processInfo.systemUptime

        let allowHumanPause = shouldTriggerHumanTakeover?() ?? true

        switch type {
        case .keyDown:
            let keyCode = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))
            if keyCode == 53 { // Escape
                lock.lock()
                let killed = escDetector.recordEscape(at: now)
                lock.unlock()
                if killed {
                    DesktopActuator.shared.cancelCurrentWork()
                    DispatchQueue.main.async { [weak self] in
                        self?.onDoubleEscape?()
                        self?.onHumanTakeover?(.doubleEscape)
                    }
                    return
                }
                DispatchQueue.main.async { [weak self] in
                    self?.onSingleEscape?()
                }
                return
            }
            guard allowHumanPause else { return }
            DispatchQueue.main.async { [weak self] in
                self?.onHumanTakeover?(.humanKeyboard)
            }

        case .mouseMoved:
            guard allowHumanPause else { return }
            let pt = event.location
            lock.lock()
            let tripped = pointerDetector.recordMove(to: pt, at: now)
            lock.unlock()
            if tripped {
                DispatchQueue.main.async { [weak self] in
                    self?.onHumanTakeover?(.humanMouse)
                }
            }

        case .leftMouseDown, .rightMouseDown:
            guard allowHumanPause else { return }
            DispatchQueue.main.async { [weak self] in
                self?.onHumanTakeover?(.humanClick)
            }

        case .scrollWheel:
            guard allowHumanPause else { return }
            DispatchQueue.main.async { [weak self] in
                self?.onHumanTakeover?(.humanScroll)
            }

        default:
            break
        }
    }
}
