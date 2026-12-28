import Cocoa
import Darwin
import EventKit
import Foundation

// ── Native macOS EventKit Calendar Bridge for Digby.app ──────────────────────
// Why this lives in Digby.app:
//   - Digby.app is a real Developer ID signed, notarized macOS .app bundle with
//     NSCalendarsFullAccessUsageDescription in Contents/Info.plist.
//   - macOS TCC's Privacy & Security → Calendars pane has NO "+" button: an app
//     ONLY appears there after a real native EKEventStore.requestFullAccessToEvents
//     call succeeds (AppleScript-ObjC cannot bridge ObjC completion blocks and
//     fails with -1723).
//   - Digby.app exposes an owner-only Unix domain socket at
//     ~/Library/Application Support/Digby/calendar.sock (0600, peer UID verified
//     via getpeereid) so DigbyAgent / DigbyHelper can read upcoming Calendar
//     events and trigger the native macOS consent prompt seamlessly under
//     Digby's real app identity.

final class CalendarBridge {
    static let shared = CalendarBridge()

    private let serverQueue = DispatchQueue(label: "ai.digby.calendar-bridge", qos: .userInitiated)
    private let clientQueue = DispatchQueue(label: "ai.digby.calendar-bridge-client", qos: .userInitiated, attributes: .concurrent)
    private var listenFd: Int32 = -1
    private var running = false
    private let requestLock = NSLock()
    private var requestInFlight = false
    /// Retained for the duration of an async EventKit consent prompt so ARC
    /// never deallocates the EKEventStore before the TCC sheet settles.
    private var pendingRequestStore: EKEventStore?
    private var lastRequestError: String?

    static var socketPath: String {
        if let env = ProcessInfo.processInfo.environment["DIGBY_CALENDAR_SOCK_PATH"], !env.isEmpty {
            return env
        }
        let appSup = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        return appSup.appendingPathComponent("Digby/calendar.sock").path
    }

    // MARK: - EventKit Authorization & Queries

    /// Non-requesting EventKit authorization tier:
    ///   0 = notDetermined, 1 = restricted, 2 = denied, 3 = fullAccess/authorized, 4 = writeOnly.
    static func authorizationTier() -> Int {
        EKEventStore.authorizationStatus(for: .event).rawValue
    }

    static var isFullAccessGranted: Bool {
        let t = authorizationTier()
        return t == 3 || t == 5
    }

    static func openCalendarSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars") {
            NSWorkspace.shared.open(url)
        }
    }

    /// How a `requestFullAccessWithOutcome` call settled — the socket layer
    /// reports `.alreadyPending` so the agent never mistakes "a request is
    /// still open" for "a request was issued and macOS decided nothing"
    /// (ticket 79eb19de: both used to collapse into `{tier:0, timedOut:false}`).
    enum ConsentRequestOutcome {
        /// The native EventKit request was issued by THIS call (a prompt may
        /// legitimately follow; the completion fires when it is answered).
        case issued
        /// A native request was already in flight — this call issued nothing.
        case alreadyPending
        /// Tier was already full-access; no request was needed.
        case decided
        /// Tier is denied/restricted/write-only — no prompt is possible.
        case blocked
    }

    /// Trigger the real native macOS Calendars consent prompt (macOS 14+
    /// requestFullAccessToEvents, macOS 12-13 requestAccess(to: .event)).
    /// If already denied/write-only, opens Privacy & Security → Calendars.
    func requestFullAccess(openSettingsIfDenied: Bool = false, completion: @escaping (Bool, Int) -> Void) {
        requestFullAccessWithOutcome(openSettingsIfDenied: openSettingsIfDenied) { granted, tier, _ in
            completion(granted, tier)
        }
    }

    /// Same as requestFullAccess, but tells the caller HOW the call settled.
    /// 79eb19de: the plain two-arg completion cannot distinguish "issued" from
    /// "already pending", which is what made the stuck-latch immediate return
    /// indistinguishable from an honest issued request on the wire.
    func requestFullAccessWithOutcome(
        openSettingsIfDenied: Bool = false,
        completion: @escaping (Bool, Int, ConsentRequestOutcome) -> Void
    ) {
        let current = Self.authorizationTier()
        if current == 3 || current == 5 {
            DispatchQueue.main.async { completion(true, current, .decided) }
            return
        }
        if current == 1 || current == 2 || current == 4 {
            if openSettingsIfDenied {
                DispatchQueue.main.async { Self.openCalendarSettings() }
            }
            DispatchQueue.main.async { completion(false, current, .blocked) }
            return
        }

        // Tier 0 (notDetermined): issue the real native EventKit request.
        requestLock.lock()
        let alreadyRunning = requestInFlight
        if !alreadyRunning { requestInFlight = true }
        requestLock.unlock()

        if alreadyRunning {
            DispatchQueue.main.async {
                completion(Self.isFullAccessGranted, Self.authorizationTier(), .alreadyPending)
            }
            return
        }

        let finish: (Bool, Error?) -> Void = { _, err in
            let errText = err?.localizedDescription
            self.requestLock.lock()
            self.requestInFlight = false
            self.pendingRequestStore = nil
            self.lastRequestError = errText
            self.requestLock.unlock()
            let tierAfter = Self.authorizationTier()
            let ok = (tierAfter == 3 || tierAfter == 5)
            if let errText = errText, !errText.isEmpty {
                NSLog("Digby CalendarBridge: EventKit request settled granted=%@ tier=%ld error=%@", ok ? "true" : "false", tierAfter, errText)
            }
            if !ok && openSettingsIfDenied && (tierAfter == 1 || tierAfter == 2 || tierAfter == 4 || errText != nil) {
                DispatchQueue.main.async { Self.openCalendarSettings() }
            }
            DispatchQueue.main.async {
                completion(ok, tierAfter, .issued)
            }
        }

        // 79eb19de: ACTUALLY activate Digby before issuing the request. The
        // comment below always claimed this, but no activation code existed —
        // and the agent launches Digby.app with `open -g` (background), the
        // exact state in which the Calendars consent sheet does not surface,
        // the native request never completes, and (with the latch bug above)
        // every later request returned instantly with the stale tier. The
        // app's own UI path does the same (main.swift activates before its
        // requestFullAccess call); activation runs on main FIRST and the
        // request fires from that same main hop, so it can never race ahead
        // of activation.
        DispatchQueue.main.async {
            NSApp.activate(ignoringOtherApps: true)
            let store = EKEventStore()
            self.requestLock.lock()
            self.pendingRequestStore = store
            self.lastRequestError = nil
            self.requestLock.unlock()
            if #available(macOS 14.0, *) {
                store.requestFullAccessToEvents { granted, err in
                    finish(granted, err)
                }
            } else {
                store.requestAccess(to: .event) { granted, err in
                    finish(granted, err)
                }
            }
        }
    }

    /// 79eb19de: release the in-flight latch from a request whose WAITING
    /// client timed out. The native request may still be pending behind a
    /// prompt the user has not answered (its own completion resets the latch
    /// again — idempotent), but the old code left the latch wedged TRUE
    /// forever after one socket timeout, which made every subsequent
    /// `action:"request"` take the alreadyPending early-return and answer
    /// `{ok:true, tier:0, timedOut:false}` immediately — the shape the live
    /// 2026-12-02 probe caught on all four Macs.
    func releaseInFlightLatch() {
        requestLock.lock()
        requestInFlight = false
        pendingRequestStore = nil
        requestLock.unlock()
    }

    /// The app bundle's own version — rides every socket response so the
    /// agent can tell a Digby.app that predates a request-honesty fix (0.2.5)
    /// from a current one. 79eb19de. Review NIT-3: the fallback is "" (NOT
    /// "0") — the agent treats an empty string as ABSENT, so a dev bundle
    /// missing CFBundleShortVersionString still surfaces the old-app hint
    /// instead of silently claiming version 0.
    static func appVersion() -> String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? ""
    }

    /// Read upcoming Calendar events for [now, now + days) using native EventKit.
    /// Enforces the exact same auth-tier gate and JSON shape as imessage-agent/src/calendar.ts.
    func listEventsJSON(days: Int) -> [String: Any] {
        let tier = Self.authorizationTier()
        let clientPath = Bundle.main.bundlePath
        if tier != 3 && tier != 5 {
            let reason = (tier == 0) ? "calendar-never-requested" : "calendar-denied"
            return [
                "ok": false,
                "reason": reason,
                "tier": tier,
                "client": clientPath,
            ]
        }

        let clampedDays = max(1, min(120, days))
        let store = EKEventStore()
        let calendars = store.calendars(for: .event)
        if calendars.isEmpty {
            return [
                "ok": false,
                "reason": "no-calendar-account",
                "tier": tier,
                "client": clientPath,
            ]
        }

        let now = Date()
        let start = Calendar.current.startOfDay(for: now)
        let end = start.addingTimeInterval(Double(clampedDays) * 86_400.0)
        let pred = store.predicateForEvents(withStart: start, end: end, calendars: nil)
        let events = store.events(matching: pred)
            .sorted { ($0.startDate ?? .distantPast) < ($1.startDate ?? .distantPast) }
            .prefix(200)

        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

        var out: [[String: Any]] = []
        out.reserveCapacity(events.count)
        for ev in events {
            let id = ev.eventIdentifier ?? ""
            if id.isEmpty { continue }
            var row: [String: Any] = [
                "id": id,
                "calendar": ev.calendar?.title ?? "",
                "allDay": ev.isAllDay,
            ]
            row["title"] = ev.title ?? NSNull()
            row["startDate"] = ev.startDate.map { iso.string(from: $0) } ?? NSNull()
            row["endDate"] = ev.endDate.map { iso.string(from: $0) } ?? NSNull()
            row["location"] = ev.location ?? NSNull()
            row["notes"] = ev.notes ?? NSNull()
            out.append(row)
        }

        return [
            "ok": true,
            "tier": tier,
            "client": clientPath,
            "events": out,
        ]
    }

    // MARK: - Owner-Only Unix Domain Socket Server (0600 + getpeereid)

    func start() {
        serverQueue.async { [weak self] in
            self?.startServerLocked()
        }
    }

    func stop() {
        running = false
        if listenFd >= 0 {
            Darwin.close(listenFd)
            listenFd = -1
        }
        try? FileManager.default.removeItem(atPath: Self.socketPath)
    }

    private func startServerLocked() {
        guard !running else { return }
        let path = Self.socketPath
        let dir = (path as NSString).deletingLastPathComponent
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        Darwin.unlink(path)

        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(path.utf8)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path) - 1
        guard pathBytes.count <= maxLen else {
            Darwin.close(fd)
            return
        }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: UInt8.self, capacity: maxLen + 1) { buf in
                for i in 0..<pathBytes.count { buf[i] = pathBytes[i] }
                buf[pathBytes.count] = 0
            }
        }

        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bindRes == 0 else {
            Darwin.close(fd)
            return
        }

        // Restrict socket strictly to the owning user (0600).
        Darwin.chmod(path, 0o600)

        guard Darwin.listen(fd, 16) == 0 else {
            Darwin.close(fd)
            Darwin.unlink(path)
            return
        }

        listenFd = fd
        running = true

        while running {
            let clientFd = Darwin.accept(fd, nil, nil)
            if clientFd < 0 {
                if !running { break }
                continue
            }
            clientQueue.async { [weak self] in
                self?.handleClient(fd: clientFd)
            }
        }
    }

    private func handleClient(fd: Int32) {
        defer { Darwin.close(fd) }

        // Verify peer belongs to the exact same macOS user UID.
        var euid: uid_t = 0
        var egid: gid_t = 0
        guard Darwin.getpeereid(fd, &euid, &egid) == 0, euid == Darwin.getuid() else {
            return
        }

        // Prevent hanging on stalled peers.
        var tv = timeval(tv_sec: 5, tv_usec: 0)
        Darwin.setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        Darwin.setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var data = Data()
        var buf = [UInt8](repeating: 0, count: 4096)
        while data.count < 16_384 {
            let n = Darwin.read(fd, &buf, buf.count)
            if n <= 0 { break }
            data.append(buf, count: n)
            if buf[0..<n].contains(0x0A) { break } // newline-delimited JSON
        }

        guard let line = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !line.isEmpty,
              let lineData = line.data(using: .utf8),
              let req = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
              let action = req["action"] as? String else {
            sendJSON(fd: fd, obj: ["ok": false, "reason": "invalid-request"])
            return
        }

        switch action {
        case "status":
            let tier = Self.authorizationTier()
            sendJSON(fd: fd, obj: [
                "ok": true,
                "granted": (tier == 3 || tier == 5),
                "tier": tier,
                "client": Bundle.main.bundlePath,
                "appVersion": Self.appVersion(),
            ])

        case "list":
            let days = (req["days"] as? Int) ?? 7
            let payload = listEventsJSON(days: days)
            sendJSON(fd: fd, obj: payload)

        case "request":
            // 79eb19de: this handler is the agent's ONLY requesting path, and
            // its old shape had two defects the live 2026-12-02 probe pinned:
            //   (1) a timeout left `requestInFlight` wedged true forever, so
            //       every later request hit the alreadyPending early-return
            //       and answered {ok:true, tier:0, timedOut:false} instantly;
            //   (2) the response could not tell "issued" from "already
            //       pending" — the agent classified both as "dispatched".
            // The fix: release the latch on timeout, activate the app before
            // issuing (in requestFullAccessWithOutcome), and report the
            // outcome + appVersion so the agent classifies honestly.
            let sema = DispatchSemaphore(value: 0)
            var grantedOut = false
            var tierOut = Self.authorizationTier()
            var alreadyInFlight = false
            requestFullAccessWithOutcome(openSettingsIfDenied: false) { granted, tier, outcome in
                // Review MINOR-4 (79eb19de): the outcome vars are read by the
                // waiting socket thread when the 60 s wait TIMES OUT while
                // this completion may be landing concurrently — serialize
                // both sides with the latch lock so a late completion can
                // never race the response bytes. (The non-timeout path is
                // ordered by the semaphore itself: unlock happens before
                // signal(), wait() returns after it.)
                self.requestLock.lock()
                grantedOut = granted
                tierOut = tier
                alreadyInFlight = (outcome == .alreadyPending)
                self.requestLock.unlock()
                sema.signal()
            }
            let waited = sema.wait(timeout: .now() + 60.0)
            let timedOut = (waited == .timedOut)
            if timedOut {
                // The waiting socket client is gone; a later request must be
                // able to re-issue (macOS coalesces TCC prompts per client, so
                // this cannot stack a second sheet). The native request's own
                // completion still fires whenever the user finally answers.
                // Snapshot the response state under the same lock the
                // completion writes under (MINOR-4), reporting OUR reading of
                // the current tier — a completion that lands after this owns
                // only dead writes.
                releaseInFlightLatch()
                requestLock.lock()
                tierOut = Self.authorizationTier()
                grantedOut = (tierOut == 3 || tierOut == 5)
                alreadyInFlight = false
                requestLock.unlock()
            }
            var payload: [String: Any] = [
                "ok": true,
                "granted": grantedOut,
                "tier": tierOut,
                "timedOut": timedOut,
                "alreadyInFlight": alreadyInFlight,
                "appVersion": Self.appVersion(),
                "client": Bundle.main.bundlePath,
            ]
            requestLock.lock()
            let errOut = lastRequestError
            requestLock.unlock()
            if let errOut = errOut, !errOut.isEmpty {
                payload["error"] = errOut
            }
            sendJSON(fd: fd, obj: payload)

        default:
            sendJSON(fd: fd, obj: ["ok": false, "reason": "unknown-action"])
        }
    }

    private func sendJSON(fd: Int32, obj: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: obj) else { return }
        data.append(0x0A)
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var sent = 0
            while sent < data.count {
                let n = Darwin.write(fd, base.advanced(by: sent), data.count - sent)
                if n <= 0 { break }
                sent += n
            }
        }
    }
}
