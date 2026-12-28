import CoreGraphics
import Foundation

// ── Monotonic Zero-PII LatencyTrace & Zero-TCC Practice Sandbox ──────────────
// 1. `LatencyTrace` / `LatencyReport`:
//    Ephemeral monotonic uptime profiler measuring real Mac wall-clock stages
//    (`endpoint`, `proposal`, `dispatch`, `performed`, `bargeInMs`, `total`,
//    and per-step phases `observe`/`plan`/`target`/`review`/`perform`/`settle`)
//    with ZERO PII (no transcript text, audio, coordinates, or display data).
// 2. `PracticeSandbox`:
//    Self-contained zero-permission simulated desktop board allowing users and
//    CI tests to verify voice command parsing, ExactLabelMatcher, approval
//    gating, and LatencyTrace with ZERO Screen Recording or Accessibility TCC grants!

struct LatencyReport: Equatable {
    enum Phase: String, CaseIterable {
        case observe
        case plan
        case target
        case review
        case perform
        case settle
    }

    let practice: Bool
    let endpoint: TimeInterval?
    var steps: [[Phase: TimeInterval]] = []
    var proposal: TimeInterval?
    var dispatch: TimeInterval?
    var performed: TimeInterval?
    var bargeIn: TimeInterval?
    var total: TimeInterval = 0
    var interrupted: Bool = false
    var reusedSpeculativeSTT: Bool = false
    var instantLocalHits: Int = 0
    var exactLabels: Int = 0

    var voiceToDispatch: TimeInterval? {
        guard let endpoint, let dispatch else { return nil }
        return endpoint + dispatch
    }

    var reviewTime: TimeInterval {
        steps.reduce(0) { $0 + ($1[.review] ?? 0) }
    }

    static func formatMs(_ seconds: TimeInterval) -> String {
        String(format: "%.1f ms", seconds * 1000.0)
    }

    var lines: [String] {
        var out: [String] = []
        if let voiceToDispatch { out.append("Speech end → dispatch   " + Self.formatMs(voiceToDispatch)) }
        if let endpoint { out.append("Speech end → accepted   " + Self.formatMs(endpoint)) }
        if let proposal { out.append("Accepted → proposal   " + Self.formatMs(proposal)) }
        if let dispatch { out.append("Accepted → dispatch   " + Self.formatMs(dispatch)) }
        if let performed { out.append("Accepted → action returned   " + Self.formatMs(performed)) }
        if let bargeIn { out.append("Barge-in flush   " + Self.formatMs(bargeIn)) }
        out.append("Accepted → " + (interrupted ? "stop" : "end") + "   " + Self.formatMs(total))
        if reviewTime > 0 { out.append("Includes approval wait   " + Self.formatMs(reviewTime)) }
        if reusedSpeculativeSTT { out.append("Reused speculative local STT") }
        if instantLocalHits > 0 { out.append("Zero-LLM instant local hits   \(instantLocalHits)") }
        if exactLabels > 0 { out.append("Exact label matches   \(exactLabels)") }
        for (i, step) in steps.enumerated() {
            let parts = Phase.allCases.compactMap { phase in
                step[phase].map { "\(phase.rawValue) \(Self.formatMs($0))" }
            }
            if !parts.isEmpty {
                out.append("Step \(i + 1)   " + parts.joined(separator: " · "))
            }
        }
        return out
    }
}

final class LatencyTrace {
    private let now: () -> TimeInterval
    private let accepted: TimeInterval
    private var last: TimeInterval
    private var activePhase: LatencyReport.Phase?
    private(set) var report: LatencyReport

    init(
        practice: Bool = false,
        voiceEnd: TimeInterval? = nil,
        now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.now = now
        let start = now()
        self.accepted = start
        self.last = start
        self.report = LatencyReport(
            practice: practice,
            endpoint: voiceEnd.map { max(0, start - $0) }
        )
    }

    private func tick() {
        let t = now()
        if let phase = activePhase, !report.steps.isEmpty {
            let idx = report.steps.count - 1
            report.steps[idx][phase, default: 0] += max(0, t - last)
        }
        last = t
    }

    func enter(_ next: LatencyReport.Phase) {
        tick()
        if next == .observe || report.steps.isEmpty {
            report.steps.append([:])
        }
        activePhase = next
    }

    func markExactLabel() { report.exactLabels += 1 }
    func markInstantLocalHit() { report.instantLocalHits += 1 }
    func markReusedSpeculativeSTT() { report.reusedSpeculativeSTT = true }
    func recordBargeIn(_ durationSec: TimeInterval) { report.bargeIn = max(0, durationSec) }

    func proposed() {
        if report.proposal == nil { report.proposal = max(0, now() - accepted) }
    }

    func dispatched() {
        if report.dispatch == nil { report.dispatch = max(0, now() - accepted) }
    }

    func performed() {
        if report.performed == nil { report.performed = max(0, now() - accepted) }
    }

    @discardableResult
    func finish(interrupted: Bool = false) -> LatencyReport {
        tick()
        activePhase = nil
        report.total = max(0, last - accepted)
        report.interrupted = interrupted
        return report
    }
}

/// Thread-safe ring buffer holding the last 10 ephemeral zero-PII `LatencyReport`s
/// for display in Digby Live settings and real-hardware telemetry inspection.
final class LatencyTraceRecorder {
    static let shared = LatencyTraceRecorder()

    private let lock = NSLock()
    private var reports: [LatencyReport] = []
    private let capacity = 10

    private init() {}

    func record(_ report: LatencyReport) {
        lock.lock()
        reports.append(report)
        if reports.count > capacity {
            reports.removeFirst(reports.count - capacity)
        }
        lock.unlock()
    }

    var latest: LatencyReport? {
        lock.lock()
        defer { lock.unlock() }
        return reports.last
    }

    var recent: [LatencyReport] {
        lock.lock()
        defer { lock.unlock() }
        return reports
    }

    func clear() {
        lock.lock()
        reports.removeAll(keepingCapacity: false)
        lock.unlock()
    }
}

// ── Zero-TCC Practice Sandbox ────────────────────────────────────────────────

/// Simulated in-memory macOS workspace for trying Digby Live voice commands,
/// ExactLabel clicking, and LatencyTrace with ZERO Screen Recording or
/// Accessibility permissions.
final class PracticeSandbox {
    struct Target: Equatable {
        let id: Int
        let label: String
        let role: String
        let rect: CGRect
    }

    static let boardSize = CGSize(width: 480, height: 160)
    static let defaultTargets: [Target] = [
        Target(id: 1, label: "Title", role: "AXTextField", rect: CGRect(x: 20, y: 20, width: 280, height: 48)),
        Target(id: 2, label: "Star", role: "AXButton", rect: CGRect(x: 320, y: 20, width: 72, height: 34)),
        Target(id: 3, label: "Save", role: "AXButton", rect: CGRect(x: 400, y: 20, width: 64, height: 34)),
        Target(id: 4, label: "Color", role: "AXButton", rect: CGRect(x: 320, y: 66, width: 144, height: 34)),
    ]

    private(set) var revision: UInt64 = 0
    private(set) var title: String = "Untitled"
    private(set) var titleFocused: Bool = false
    private(set) var starred: Bool = false
    private(set) var saved: Bool = false
    private(set) var blueTheme: Bool = false

    func reset() {
        revision &+= 1
        title = "Untitled"
        titleFocused = false
        starred = false
        saved = false
        blueTheme = false
    }

    func ocrCandidates() -> [OCRCandidate] {
        Self.defaultTargets.map { OCRCandidate(text: $0.label, rect: $0.rect) }
    }

    /// Execute a spoken command against the zero-TCC sandbox using the real
    /// `InstantCommandRouter` + `ExactLabelMatcher` + `LatencyTrace`.
    @discardableResult
    func runCommand(_ raw: String, trace: LatencyTrace? = nil) -> (ok: Bool, note: String) {
        trace?.enter(.observe)
        let candidates = ocrCandidates()
        trace?.enter(.plan)

        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("type ") {
            let text = String(trimmed.dropFirst(5)).trimmingCharacters(in: .whitespacesAndNewlines)
            guard titleFocused else {
                return (false, "Click Title before typing in Practice mode.")
            }
            trace?.proposed()
            trace?.enter(.perform)
            trace?.dispatched()
            title = String(text.prefix(80))
            titleFocused = false
            saved = false
            revision &+= 1
            trace?.performed()
            return (true, "Typed '\(title)' into Title")
        }

        guard let parsed = InstantCommandRouter.parse(trimmed, frontmostBundleID: nil) else {
            return (false, "Practice mode supports 'click Title/Star/Save/Color' and 'type ...'")
        }

        switch parsed {
        case .exactLabelClick(let label, let literal, _, _):
            trace?.enter(.target)
            guard case .matched(let hit) = ExactLabelMatcher.match(query: label, literal: literal, candidates: candidates) else {
                return (false, "Label '\(label)' not found or ambiguous on Practice board.")
            }
            trace?.markExactLabel()
            trace?.markInstantLocalHit()
            trace?.proposed()
            trace?.enter(.perform)
            trace?.dispatched()
            let note = applyClick(at: CGPoint(x: hit.rect.midX, y: hit.rect.midY))
            trace?.performed()
            return (true, note)
        default:
            return (false, "Unsupported command in Practice sandbox.")
        }
    }

    private func applyClick(at point: CGPoint) -> String {
        guard let target = Self.defaultTargets.first(where: { $0.rect.contains(point) }) else {
            return "Missed target"
        }
        revision &+= 1
        titleFocused = (target.id == 1)
        switch target.id {
        case 1: return "Focused Title field"
        case 2:
            starred.toggle()
            return starred ? "Starred note" : "Unstarred note"
        case 3:
            saved = true
            return "Saved note '\(title)'"
        case 4:
            blueTheme.toggle()
            return blueTheme ? "Switched theme to Blue" : "Switched theme to Warm"
        default:
            return "Clicked \(target.label)"
        }
    }
}
