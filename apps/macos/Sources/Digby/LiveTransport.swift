import Cocoa
import CoreGraphics
import Foundation

// ── Persistent Bidirectional WebSocket Transport (`Digby.app` <-> Backend) ───
// Connects directly to `wss://digby.ai/api/digby/desktop-live/ws` using
// Apple's native `URLSessionWebSocketTask` (zero external dependencies),
// authenticated via Digby's signed-in JWT Bearer token.
//
// Each incoming computer-use command executes IN-PROCESS inside Digby.app
// (ScreenStreamManager + SecureFieldMask + AccessibilityEngine + DesktopActuator)
// and returns the action outcome + visually settled redacted JPEG + AX elements
// in ONE single round-trip — eliminating Redis 1s polling, `screencapture` CLI,
// `sips` CLI, `osascript` JXA, and `digby-ax` subprocess spawns.

// ── Binary WebSocket Frame Codec (13-byte DL v1 Header) ──────────────────────
// Wire layout (big-endian):
//   [0..1]  Magic "DL" (0x44, 0x4C)
//   [2]     Version = 0x01
//   [3]     FrameType (0x01 = screenshot JPEG result, 0x02 = zoom crop JPEG, 0x03 = PCM)
//   [4]     Flags = 0x00
//   [5..8]  UInt32 metadata JSON length (UTF-8 bytes, omits screenshotBase64)
//   [9..12] UInt32 binary payload length (raw JPEG/PCM bytes)
//   [13..]  metadata JSON bytes || raw binary payload bytes
// Saves ~33% uplink bandwidth vs JSON+base64 and avoids client-side base64 bloat.
enum BinaryLiveFrame {
    static let magic0: UInt8 = 0x44 // 'D'
    static let magic1: UInt8 = 0x4C // 'L'
    static let version: UInt8 = 0x01
    static let headerLength = 13

    enum FrameType: UInt8 {
        case screenshotResult = 0x01
        case inspectCropResult = 0x02
        case pcmAudio = 0x03
    }

    static func encode(frameType: FrameType, metadataJSON: Data, payload: Data, flags: UInt8 = 0) -> Data {
        var out = Data(capacity: headerLength + metadataJSON.count + payload.count)
        out.append(magic0)
        out.append(magic1)
        out.append(version)
        out.append(frameType.rawValue)
        out.append(flags)
        var metaLen = UInt32(metadataJSON.count).bigEndian
        var payLen = UInt32(payload.count).bigEndian
        withUnsafeBytes(of: &metaLen) { out.append(contentsOf: $0) }
        withUnsafeBytes(of: &payLen) { out.append(contentsOf: $0) }
        out.append(metadataJSON)
        out.append(payload)
        return out
    }

    static func decode(_ data: Data) -> (frameType: FrameType, flags: UInt8, metadataJSON: Data, payload: Data)? {
        guard data.count >= headerLength else { return nil }
        let b = [UInt8](data.prefix(headerLength))
        guard b[0] == magic0, b[1] == magic1, b[2] == version,
              let ft = FrameType(rawValue: b[3]) else { return nil }
        let metaLen = Int(UInt32(b[5]) << 24 | UInt32(b[6]) << 16 | UInt32(b[7]) << 8 | UInt32(b[8]))
        let payLen = Int(UInt32(b[9]) << 24 | UInt32(b[10]) << 16 | UInt32(b[11]) << 8 | UInt32(b[12]))
        guard metaLen >= 0, payLen >= 0, data.count == headerLength + metaLen + payLen else { return nil }
        let metaRange = headerLength..<(headerLength + metaLen)
        let payRange = (headerLength + metaLen)..<data.count
        return (ft, b[4], data.subdata(in: metaRange), data.subdata(in: payRange))
    }
}

// ── Command Idempotency Ring (256 Bounded IDs) ───────────────────────────────
/// Prevents duplicate execution of replayed WebSocket command envelopes across
/// reconnects or retried frames without unbounded memory growth.
struct SeenCommandRing {
    let capacity: Int
    private var order: [String] = []
    private var seen: Set<String> = []

    init(capacity: Int = 256) {
        self.capacity = max(16, capacity)
    }

    /// Returns `true` if `cmdId` was NEVER seen before (and records it);
    /// returns `false` if `cmdId` is a duplicate.
    mutating func accept(_ cmdId: String) -> Bool {
        let key = cmdId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return true }
        if seen.contains(key) {
            return false
        }
        seen.insert(key)
        order.append(key)
        if order.count > capacity {
            let evicted = order.removeFirst()
            seen.remove(evicted)
        }
        return true
    }

    mutating func reset() {
        order.removeAll(keepingCapacity: true)
        seen.removeAll(keepingCapacity: true)
    }
}

// ── Observation-Epoch & Visual-Geometry Pre-Execution Gate ──────────────────
/// Verifies that mutating computer-use actions still match the latest captured
/// screen generation, state ID, and image dimensions before posting HID input.
struct ObservationEpochValidator {
    static let mutatingActions: Set<String> = [
        "click", "drag", "path", "type", "key", "hold", "window", "ax_action",
    ]

    struct Snapshot {
        let frameGeneration: Int
        let stateId: String
        let imageWidth: Int
        let imageHeight: Int
        let heldBySecureField: Bool
    }

    /// Returns `nil` when safe to execute, or a canonical stale-state rejection string.
    static func validate(action: [String: Any], against snap: Snapshot) -> String? {
        let name = ((action["name"] as? String) ?? "").lowercased()
        guard mutatingActions.contains(name) else { return nil }

        if snap.heldBySecureField {
            return "secure_field_held: screen capture is paused on a password field — re-observe before acting"
        }
        if let expGen = (action["expectedFrameGeneration"] as? NSNumber)?.intValue,
           snap.frameGeneration > 0,
           expGen != snap.frameGeneration {
            return "state_stale: frame generation drifted (expected \(expGen), current \(snap.frameGeneration))"
        }
        if let expState = action["expectedStateId"] as? String,
           !expState.isEmpty,
           !snap.stateId.isEmpty,
           expState != snap.stateId {
            return "state_stale: observation state drifted (expected \(expState), current \(snap.stateId))"
        }
        if let expW = (action["expectedImageWidth"] as? NSNumber)?.intValue,
           let expH = (action["expectedImageHeight"] as? NSNumber)?.intValue,
           snap.imageWidth > 0, snap.imageHeight > 0,
           (expW != snap.imageWidth || expH != snap.imageHeight) {
            return "visual_geometry_changed: display image size changed from \(expW)x\(expH) to \(snap.imageWidth)x\(snap.imageHeight)"
        }
        return nil
    }
}

final class DesktopLiveTransport: NSObject, URLSessionWebSocketDelegate {
    static let shared = DesktopLiveTransport()

    enum ConnectionState: String {
        case disconnected
        case connecting
        case connected
    }

    var authTokenProvider: ((@escaping (String?) -> Void) -> Void)?
    /// Optional token-refresh hook (calls `/api/auth/refresh` in WKWebView) invoked
    /// automatically when the WebSocket handshake hits HTTP 401/403 or JWT expiry.
    var authTokenRefreshProvider: ((@escaping (String?) -> Void) -> Void)?
    var onStateChange: ((ConnectionState) -> Void)?
    /// Invoked on main thread when the server's Live Brain emits a final spoken reply capsule.
    var onSpeakOverlayReply: ((String, Bool) -> Void)?
    /// Invoked on main thread whenever a standalone Live turn starts, updates, or finishes.
    var onLiveTurnStateChange: ((Bool, String, String?) -> Void)?

    private var _state: ConnectionState = .disconnected
    var state: ConnectionState {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _state
    }

    private var _isLiveTurnActive = false
    private var _activeLiveMode = "drive"
    private var _activeLiveGhost = false
    private var _serverSupportsLiveSession = false

    /// True while a standalone Digby Computer Use live turn is actively executing on the backend.
    var isLiveTurnActive: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _isLiveTurnActive
    }

    var activeLiveMode: String {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _activeLiveMode
    }

    var serverSupportsLiveSession: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _serverSupportsLiveSession
    }

    private func setState(_ next: ConnectionState) {
        stateLock.lock()
        let changed = (_state != next)
        _state = next
        stateLock.unlock()
        guard changed else { return }
        DispatchQueue.main.async { [weak self] in
            self?.onStateChange?(next)
        }
    }

    private let workQueue = DispatchQueue(label: "ai.digby.desktop.live-exec", qos: .userInitiated)
    private let stateLock = NSLock()
    private var urlSession: URLSession?
    private var task: URLSessionWebSocketTask?
    private var started = false
    private var isConnecting = false
    private var connectEpoch: UInt64 = 0
    private var reconnectAttempt = 0
    private var reconnectWork: DispatchWorkItem?
    private var pingTimer: DispatchSourceTimer?
    private var shouldRefreshTokenNextConnect = false
    private var lastConnectOpenedAt: TimeInterval = 0
    private var pendingLiveTurnPayload: [String: Any]? = nil
    private var seenCommands = SeenCommandRing(capacity: 256)

    /// Cached geometry + CGImage + observation epoch from the most recent captured frame so
    /// image-pixel click/drag/path coordinates map accurately AND pre-click TOCTOU
    /// patches & state-epoch validators verify against the exact frame the vision model saw.
    private var lastFrameBounds: CGRect = CGDisplayBounds(CGMainDisplayID())
    private var lastFrameDisplayId: CGDirectDisplayID = CGMainDisplayID()
    private var lastFrameImageWidth: Int = 1280
    private var lastFrameImageHeight: Int = 800
    private var lastFrameCGImage: CGImage? = nil
    private var lastFrameJPEGData: Data? = nil
    private var lastFrameHash: UInt64 = 0
    private var lastFrameGeneration: Int = 0
    private var lastStateId: String = ""
    private var lastFrameHeldBySecureField: Bool = false
    /// Frontmost app name captured with the most recent observation frame.
    /// Passed to drive-mode click/type/key so the actuator re-asserts the app
    /// the model last saw when another app (e.g. Digby's own window) steals
    /// focus between observation and the next input action.
    private var _lastObservedFrontmostApp: String? = nil
    private var lastObservedFrontmostApp: String? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _lastObservedFrontmostApp
    }

    private func setLastObservedFrontmostApp(_ app: String) {
        stateLock.lock()
        _lastObservedFrontmostApp = app
        stateLock.unlock()
    }

    private let deviceId: String
    private let deviceName: String
    private let appVersion: String

    private override init() {
        let ud = UserDefaults.standard
        if let existing = ud.string(forKey: "digbyDesktopLiveDeviceId"), !existing.isEmpty {
            self.deviceId = existing
        } else {
            let fresh = "mac_\(UUID().uuidString.lowercased().prefix(16))"
            ud.set(fresh, forKey: "digbyDesktopLiveDeviceId")
            self.deviceId = fresh
        }
        let rawName = (Host.current().localizedName ?? ProcessInfo.processInfo.hostName)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        self.deviceName = rawName.isEmpty ? "Mac" : rawName
        self.appVersion = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.2.12"
        super.init()
    }

    func start() {
        stateLock.lock()
        if started {
            stateLock.unlock()
            return
        }
        started = true
        stateLock.unlock()
        connectNow()
    }

    func stop() {
        stateLock.lock()
        started = false
        isConnecting = false
        connectEpoch &+= 1
        reconnectWork?.cancel()
        reconnectWork = nil
        pingTimer?.cancel()
        pingTimer = nil
        let existingTask = task
        task = nil
        stateLock.unlock()

        existingTask?.cancel(with: .normalClosure, reason: nil)
        ScreenStreamManager.shared.stopStreaming()
        setState(.disconnected)
    }

    /// Reconnect immediately (e.g. after sign-in or token refresh).
    func reconnectIfNeeded() {
        stateLock.lock()
        let shouldConnect = started && !isConnecting && task == nil
        if shouldConnect {
            reconnectAttempt = 0
            reconnectWork?.cancel()
            reconnectWork = nil
        }
        stateLock.unlock()
        guard shouldConnect else { return }
        connectNow()
    }

    /// Bounded exponential backoff (1.5 s -> 3 s -> 6 s -> ... -> 180 s) so
    /// offline / signed-out / non-upgrading states idle cleanly at ~0% CPU.
    static func reconnectDelay(attempt: Int, minDelaySec: Double = 1.5) -> Double {
        let clampedAttempt = max(1, min(attempt, 8))
        let expDelay = 1.5 * pow(2.0, Double(clampedAttempt - 1))
        return max(minDelaySec, min(180.0, expDelay))
    }

    // MARK: - Connection Management

    private func wsEndpointURL() -> URL {
        return DigbyServerConfig.shared.desktopLiveWSURL
    }

    private func connectNow() {
        stateLock.lock()
        guard started, !isConnecting, task == nil else {
            stateLock.unlock()
            return
        }
        isConnecting = true
        connectEpoch &+= 1
        let myEpoch = connectEpoch
        let wantRefresh = shouldRefreshTokenNextConnect
        shouldRefreshTokenNextConnect = false
        reconnectWork?.cancel()
        reconnectWork = nil
        stateLock.unlock()

        let activeProvider: ((@escaping (String?) -> Void) -> Void)? =
            (wantRefresh && authTokenRefreshProvider != nil) ? authTokenRefreshProvider : authTokenProvider

        guard let provider = activeProvider else {
            stateLock.lock()
            isConnecting = false
            stateLock.unlock()
            scheduleReconnect()
            return
        }

        setState(.connecting)
        // Always invoke authTokenProvider on the main thread because AppDelegate
        // reads/refreshes the token via WKWebView.evaluateJavaScript (main-thread only).
        let invokeProvider = { [weak self] in
            guard let self = self else { return }
            provider { [weak self] token in
                guard let self = self else { return }
                guard let tok = token, !tok.isEmpty else {
                    // If a refresh returned empty, fall back once to regular token provider next attempt.
                    self.stateLock.lock()
                    let current = (self.connectEpoch == myEpoch)
                    if current {
                        self.isConnecting = false
                    }
                    self.stateLock.unlock()
                    guard current else { return }
                    self.setState(.disconnected)
                    self.scheduleReconnect(minDelaySec: 12.0)
                    return
                }
                self.openSocket(withToken: tok, epoch: myEpoch)
            }
        }
        if Thread.isMainThread {
            invokeProvider()
        } else {
            DispatchQueue.main.async(execute: invokeProvider)
        }
    }

    private func openSocket(withToken token: String, epoch: UInt64) {
        stateLock.lock()
        guard started, connectEpoch == epoch else {
            if connectEpoch == epoch {
                isConnecting = false
            }
            stateLock.unlock()
            return
        }
        isConnecting = false
        task?.cancel(with: .goingAway, reason: nil)
        if urlSession == nil {
            let cfg = URLSessionConfiguration.default
            cfg.waitsForConnectivity = true
            urlSession = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
        }
        var req = URLRequest(url: wsEndpointURL())
        req.timeoutInterval = 20
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        guard let session = urlSession else {
            stateLock.unlock()
            scheduleReconnect()
            return
        }
        let ws = session.webSocketTask(with: req)
        ws.maximumMessageSize = 16 * 1024 * 1024
        task = ws
        stateLock.unlock()

        ws.resume()
        receiveNext(on: ws)
    }

    private func scheduleReconnect(minDelaySec: Double = 1.5) {
        stateLock.lock()
        guard started else {
            stateLock.unlock()
            return
        }
        reconnectWork?.cancel()
        reconnectAttempt = min(reconnectAttempt + 1, 8)
        let delay = Self.reconnectDelay(attempt: reconnectAttempt, minDelaySec: minDelaySec)
        let work = DispatchWorkItem { [weak self] in
            self?.connectNow()
        }
        reconnectWork = work
        stateLock.unlock()

        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func startKeepalivePing(on ws: URLSessionWebSocketTask) {
        stateLock.lock()
        pingTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + 15.0, repeating: 15.0)
        timer.setEventHandler { [weak self, weak ws] in
            guard let self = self, let ws = ws, ws.state == .running else { return }
            self.sendJSON([
                "type": "heartbeat",
                "deviceId": self.deviceId,
                "deviceName": self.deviceName,
                "version": self.appVersion,
                "accessibility": PermissionHelper.isGranted(.accessibility),
                "screenRecording": PermissionHelper.isGranted(.screenRecording),
            ], on: ws)
            ws.sendPing { [weak self, weak ws] err in
                guard let self = self, let ws = ws else { return }
                if err != nil {
                    self.handleDisconnect(ws)
                }
            }
        }
        pingTimer = timer
        stateLock.unlock()
        timer.resume()
    }

    private func handleDisconnect(_ ws: URLSessionWebSocketTask, authFailed: Bool = false) {
        stateLock.lock()
        guard task === ws else {
            stateLock.unlock()
            return
        }
        task = nil
        isConnecting = false
        pingTimer?.cancel()
        pingTimer = nil
        let wasTurnActive = _isLiveTurnActive
        _isLiveTurnActive = false
        _serverSupportsLiveSession = false
        let quickDrop = lastConnectOpenedAt == 0 || (ProcessInfo.processInfo.systemUptime - lastConnectOpenedAt) < 5.0
        if authFailed || quickDrop {
            shouldRefreshTokenNextConnect = true
        }
        let shouldReconnect = started
        stateLock.unlock()

        DesktopActuator.shared.releaseAllHeldInputs()
        ws.cancel(with: .goingAway, reason: nil)
        setState(.disconnected)
        if wasTurnActive {
            DispatchQueue.main.async { [weak self] in
                AnnotationOverlayController.shared.updateAgentCursor(quartzPoint: nil)
                DigbyLiveHUD.shared.show(phase: .paused(reason: "Reconnecting…"))
                self?.onLiveTurnStateChange?(false, self?.activeLiveMode ?? "drive", "Reconnecting…")
            }
        }
        if shouldReconnect {
            scheduleReconnect(minDelaySec: authFailed ? 1.5 : 1.5)
        }
    }

    // MARK: - Standalone Digby Computer Use Live Client Senders (Zero Chat Creation)

    /// Submit a spoken or typed Live Overlay command straight to the backend's
    /// standalone `DesktopLiveSession` over the persistent WebSocket (zero chat creation!).
    @discardableResult
    func sendLiveTurn(
        text: String,
        mode: String = "drive",
        runningApps: [String] = [],
        frontmostApp: String? = nil,
        speakReplies: Bool = true,
        ghost: Bool = false
    ) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let turnId = "live_\(UUID().uuidString.lowercased().prefix(12))"
        var payload: [String: Any] = [
            "type": "live_turn",
            "turnId": turnId,
            "text": trimmed,
            "mode": mode,
            "runningApps": runningApps,
            "speakReplies": speakReplies,
            "ghost": ghost,
        ]
        if let front = frontmostApp, !front.isEmpty {
            payload["frontmostApp"] = front
        }

        stateLock.lock()
        _isLiveTurnActive = true
        _activeLiveMode = mode
        _activeLiveGhost = ghost
        let ws = task
        let ready = (_state == .connected && ws != nil && ws?.state == .running)
        if !ready {
            // Queue the latest Live command while the socket finishes connecting/refreshing!
            pendingLiveTurnPayload = payload
        }
        stateLock.unlock()

        if ready, let ws = ws {
            sendJSON(payload, on: ws)
            return true
        }
        reconnectIfNeeded()
        return false
    }

    /// Steer an in-flight Live turn verbally mid-execution (interrupts stale batched calls).
    @discardableResult
    func sendLiveSteer(text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        stateLock.lock()
        let ws = task
        let ready = (_state == .connected && ws != nil && ws?.state == .running)
        stateLock.unlock()
        guard ready, let ws = ws else { return false }
        sendJSON(["type": "live_steer", "text": trimmed], on: ws)
        return true
    }

    /// Cancel an active Live turn immediately and release all held synthetic inputs.
    @discardableResult
    func sendLiveCancel(reason: String = "Stopped") -> Bool {
        DesktopActuator.shared.cancelCurrentWork()
        stateLock.lock()
        _isLiveTurnActive = false
        pendingLiveTurnPayload = nil
        let ws = task
        let ready = (_state == .connected && ws != nil && ws?.state == .running)
        stateLock.unlock()
        DispatchQueue.main.async { [weak self] in
            AnnotationOverlayController.shared.updateAgentCursor(quartzPoint: nil)
            self?.onLiveTurnStateChange?(false, self?.activeLiveMode ?? "drive", reason)
        }
        guard ready, let ws = ws else { return false }
        sendJSON(["type": "live_cancel", "reason": reason], on: ws)
        return true
    }

    /// Clear short-term Live rolling history (e.g. when closing the Live HUD).
    @discardableResult
    func sendLiveReset() -> Bool {
        stateLock.lock()
        pendingLiveTurnPayload = nil
        let ws = task
        let ready = (_state == .connected && ws != nil && ws?.state == .running)
        stateLock.unlock()
        guard ready, let ws = ws else { return false }
        sendJSON(["type": "live_reset"], on: ws)
        return true
    }

    // MARK: - URLSessionWebSocketDelegate

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        stateLock.lock()
        guard task === webSocketTask else {
            stateLock.unlock()
            return
        }
        reconnectAttempt = 0
        lastConnectOpenedAt = ProcessInfo.processInfo.systemUptime
        seenCommands.reset()
        stateLock.unlock()

        setState(.connected)
        sendJSON([
            "type": "hello",
            "deviceId": deviceId,
            "deviceName": deviceName,
            "platform": "darwin",
            "version": appVersion,
            "capabilities": [
                "computer",
                "ax_inprocess",
                "screen_stream",
                "secure_field_mask",
                "background_mode",
                "guide_mode",
                "drag",
                "path",
                "hold",
                "hover",
                "window",
                "inspect",
                "target_preview",
                "approval_card",
                "binary_frames",
                "live_session",
                "observation_state_epoch",
            ],
            "accessibility": PermissionHelper.isGranted(.accessibility),
            "screenRecording": PermissionHelper.isGranted(.screenRecording),
        ], on: webSocketTask)
        startKeepalivePing(on: webSocketTask)
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        let authFail = (closeCode == .policyViolation)
        handleDisconnect(webSocketTask, authFailed: authFail)
    }

    func urlSession(
        _ session: URLSession,
        task sessionTask: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        if let ws = sessionTask as? URLSessionWebSocketTask {
            let status = (sessionTask.response as? HTTPURLResponse)?.statusCode ?? 0
            let authFail = (status == 401 || status == 403)
            handleDisconnect(ws, authFailed: authFail)
        }
    }

    // MARK: - Message Receive & Command Dispatch

    private func receiveNext(on ws: URLSessionWebSocketTask) {
        ws.receive { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .failure:
                self.handleDisconnect(ws)
            case .success(let message):
                switch message {
                case .string(let text):
                    if let data = text.data(using: .utf8) {
                        self.handleIncomingJSON(data, on: ws)
                    }
                case .data(let data):
                    self.handleIncomingJSON(data, on: ws)
                @unknown default:
                    break
                }
                self.receiveNext(on: ws)
            }
        }
    }

    private func sendJSON(_ payload: [String: Any], on ws: URLSessionWebSocketTask) {
        guard ws.state == .running else { return }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: data, encoding: .utf8) else { return }
        ws.send(.string(text)) { [weak self, weak ws] err in
            guard let self = self, let ws = ws else { return }
            if err != nil {
                self.handleDisconnect(ws)
            }
        }
    }

    private func handleIncomingJSON(_ data: Data, on ws: URLSessionWebSocketTask) {
        guard let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = msg["type"] as? String else { return }

        if type == "hello_ack" {
            let liveReady = (msg["liveSessionReady"] as? Bool) == true
            stateLock.lock()
            _serverSupportsLiveSession = liveReady
            let queued = pendingLiveTurnPayload
            pendingLiveTurnPayload = nil
            stateLock.unlock()
            if liveReady, let queued = queued {
                sendJSON(queued, on: ws)
            }
            return
        }

        if type == "hud" {
            handleServerHudPush(msg)
            return
        }

        if type == "cancel" {
            DesktopActuator.shared.cancelCurrentWork()
            return
        }
        guard type == "cmd",
              let cmdId = msg["cmdId"] as? String,
              let action = msg["action"] as? [String: Any] else { return }

        // Command idempotency: never execute a duplicate cmdId twice!
        stateLock.lock()
        let accepted = seenCommands.accept(cmdId)
        stateLock.unlock()
        guard accepted else {
            self.sendJSON([
                "type": "result",
                "cmdId": cmdId,
                "result": ["ok": false, "error": "duplicate_cmd_id: command '\(cmdId)' already executed"],
            ], on: ws)
            return
        }

        workQueue.async { [weak self] in
            guard let self = self else { return }
            DesktopActuator.shared.resetCancel()
            let (result, rawJPEG, binaryType) = self.executeCommandWithBinaryPayload(action)
            if let jpeg = rawJPEG, let bt = binaryType {
                var stripped = result
                stripped.removeValue(forKey: "screenshotBase64")
                let envelope: [String: Any] = [
                    "type": "result",
                    "cmdId": cmdId,
                    "result": stripped,
                ]
                if let metaData = try? JSONSerialization.data(withJSONObject: envelope) {
                    let frame = BinaryLiveFrame.encode(frameType: bt, metadataJSON: metaData, payload: jpeg)
                    ws.send(.data(frame)) { [weak self] err in
                        if err != nil {
                            self?.handleDisconnect(ws)
                        }
                    }
                    return
                }
            }
            self.sendJSON([
                "type": "result",
                "cmdId": cmdId,
                "result": result,
            ], on: ws)
        }
    }

    /// Direct server -> HUD push frames from `DesktopLiveSession` (zero chat creation!).
    private func handleServerHudPush(_ msg: [String: Any]) {
        let op = ((msg["op"] as? String) ?? "").lowercased()
        switch op {
        case "working":
            let title = (msg["title"] as? String) ?? "Working"
            let mode = (msg["mode"] as? String) ?? activeLiveMode
            stateLock.lock()
            _isLiveTurnActive = true
            _activeLiveMode = mode
            stateLock.unlock()
            DigbyLiveHUD.shared.show(phase: .working(title: title))
            DispatchQueue.main.async { [weak self] in
                self?.onLiveTurnStateChange?(true, mode, title)
            }
        case "reply":
            let text = (msg["text"] as? String) ?? ""
            let streaming = (msg["streaming"] as? Bool) ?? false
            let id = (msg["id"] as? String) ?? UUID().uuidString
            let speak = (msg["speak"] as? Bool) ?? false
            stateLock.lock()
            let ghost = _activeLiveGhost
            stateLock.unlock()
            if !text.isEmpty {
                DigbyLiveHUD.shared.pushReplyCapsule(id: id, text: text, streaming: streaming)
                if !streaming && speak {
                    DispatchQueue.main.async { [weak self] in
                        self?.onSpeakOverlayReply?(text, ghost)
                    }
                }
            }
        case "listening":
            stateLock.lock()
            _isLiveTurnActive = false
            let mode = _activeLiveMode
            stateLock.unlock()
            AnnotationOverlayController.shared.updateAgentCursor(quartzPoint: nil)
            if DigbyLiveHUD.shared.isVisible {
                DigbyLiveHUD.shared.show(phase: .listening)
            }
            DispatchQueue.main.async { [weak self] in
                self?.onLiveTurnStateChange?(false, mode, nil)
            }
        case "paused":
            let reason = (msg["reason"] as? String) ?? "Paused"
            stateLock.lock()
            _isLiveTurnActive = false
            let mode = _activeLiveMode
            stateLock.unlock()
            AnnotationOverlayController.shared.updateAgentCursor(quartzPoint: nil)
            if DigbyLiveHUD.shared.isVisible {
                DigbyLiveHUD.shared.show(phase: .paused(reason: reason))
            }
            DispatchQueue.main.async { [weak self] in
                self?.onLiveTurnStateChange?(false, mode, reason)
            }
        case "hide":
            stateLock.lock()
            _isLiveTurnActive = false
            stateLock.unlock()
            AnnotationOverlayController.shared.updateAgentCursor(quartzPoint: nil)
            DigbyLiveHUD.shared.hide()
        default:
            break
        }
    }

    // MARK: - Single-Round-Trip In-Process Command Execution

    private func executeCommandWithBinaryPayload(_ action: [String: Any]) -> (json: [String: Any], jpeg: Data?, frameType: BinaryLiveFrame.FrameType?) {
        let name = ((action["name"] as? String) ?? "").lowercased()
        if name == "inspect" {
            let (json, jpeg) = handleInspectCommand(action)
            return (json, jpeg, jpeg != nil ? .inspectCropResult : nil)
        }
        if name == "target_preview" {
            return (handleTargetPreviewCommand(action), nil, nil)
        }
        lastFrameJPEGData = nil
        let json = executeCommand(action)
        if let raw = lastFrameJPEGData, !raw.isEmpty {
            return (json, raw, .screenshotResult)
        }
        if let b64 = json["screenshotBase64"] as? String, !b64.isEmpty, let raw = Data(base64Encoded: b64) {
            return (json, raw, .screenshotResult)
        }
        return (json, nil, nil)
    }

    private func handleInspectCommand(_ action: [String: Any]) -> ([String: Any], Data?) {
        guard let x = num(action["x"]), let y = num(action["y"]),
              lastFrameImageWidth > 0, lastFrameImageHeight > 0 else {
            return (["ok": false, "error": "inspect requires numeric x and y in image pixels"], nil)
        }
        let normX = x / Double(lastFrameImageWidth)
        let normY = y / Double(lastFrameImageHeight)
        let zoom = num(action["zoom"]) ?? 3.0
        let wFrac = num(action["width"]).map { $0 / Double(lastFrameImageWidth) } ?? (1.0 / max(1.5, min(4.0, zoom)))
        let hFrac = num(action["height"]).map { $0 / Double(lastFrameImageHeight) } ?? (1.0 / max(1.5, min(4.0, zoom)))
        let crop = ScreenStreamManager.shared.captureZoomCrop(
            normalizedX: normX,
            normalizedY: normY,
            widthFraction: wFrac,
            heightFraction: hFrac,
            zoom: zoom,
            captureDisplay: action["captureDisplay"]
        )
        guard crop.ok, let jpeg = crop.jpegData else {
            return (["ok": false, "error": crop.error ?? "Zoom crop failed"], nil)
        }
        let json: [String: Any] = [
            "ok": true,
            "screenshotBase64": jpeg.base64EncodedString(),
            "imageWidth": crop.width,
            "imageHeight": crop.height,
            "actionNote": String(format: "%.1fx high-resolution zoom crop around (%d, %d)", max(1.5, min(4.0, zoom)), Int(x), Int(y)),
        ]
        return (json, jpeg)
    }

    /// Speculative cursor pre-glide: glides ONLY the non-mutating Digby overlay
    /// pointer and self-dodges the floating pill while safety/model checks finish.
    private func handleTargetPreviewCommand(_ action: [String: Any]) -> [String: Any] {
        guard let x = num(action["x"]), let y = num(action["y"]),
              lastFrameImageWidth > 0, lastFrameImageHeight > 0 else {
            return ["ok": false, "error": "target_preview requires x and y"]
        }
        let pt = DesktopActuator.imageToScreenPoint(
            x: x,
            y: y,
            imageWidth: lastFrameImageWidth,
            imageHeight: lastFrameImageHeight,
            displayBounds: lastFrameBounds
        )
        DigbyLiveHUD.shared.avoid(quartzRect: CGRect(x: pt.x - 24, y: pt.y - 24, width: 48, height: 48))
        AnnotationOverlayController.shared.updateAgentCursor(quartzPoint: pt, clicked: false)
        return ["ok": true, "previewed": true]
    }

    private func executeCommand(_ action: [String: Any]) -> [String: Any] {
        let name = ((action["name"] as? String) ?? "").lowercased()
        let modeRaw = ((action["mode"] as? String) ?? "drive").lowercased()
        let mode = DesktopActuator.ExecutionMode(rawValue: modeRaw) ?? .drive
        let allowSensitive = (action["allowSensitiveApp"] as? Bool) == true
        let captureDisplay = action["captureDisplay"]
        let includeScreenshot = (action["includeScreenshot"] as? Bool) ?? true

        if name == "screenshot" {
            return buildScreenshotPayload(captureDisplay: captureDisplay, actionNote: nil)
        }

        // Phase 2: Guidance annotations, Set-of-Mark number badges, HUD & cropped visual approval
        if name == "annotate" {
            return handleAnnotateCommand(action)
        }
        if name == "show_numbers" {
            return handleShowNumbersCommand(action)
        }
        if name == "hud" {
            return handleHudCommand(action)
        }
        if name == "approval" || name == "approval_card" {
            return handleApprovalCommand(action)
        }

        let preHash = lastFrameHash
        let displayId = lastFrameDisplayId
        let bounds = lastFrameBounds
        let imgW = lastFrameImageWidth
        let imgH = lastFrameImageHeight
        let prevCG = lastFrameCGImage

        // Observation state-epoch & visual-geometry pre-execution validation:
        // reject stale actions cleanly so the agent re-observes instead of blind-clicking!
        let epochSnap = ObservationEpochValidator.Snapshot(
            frameGeneration: lastFrameGeneration,
            stateId: lastStateId,
            imageWidth: imgW,
            imageHeight: imgH,
            heldBySecureField: lastFrameHeldBySecureField
        )
        if let epochRejection = ObservationEpochValidator.validate(action: action, against: epochSnap) {
            return ["ok": false, "error": epochRejection]
        }

        var outcome = DesktopActuator.ActionOutcome(ok: false, note: nil, error: "Unknown action '\(name)'", blockedByPolicy: false)
        var clickVerificationBeforePatch: FrameGate.Patch? = nil

        switch name {
        case "click":
            guard let x = num(action["x"]), let y = num(action["y"]) else {
                return ["ok": false, "error": "click requires numeric x and y"]
            }
            let pt = DesktopActuator.imageToScreenPoint(x: x, y: y, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
            if mode == .drive {
                DigbyLiveHUD.shared.avoid(quartzRect: CGRect(x: pt.x - 24, y: pt.y - 24, width: 48, height: 48))
                AnnotationOverlayController.shared.updateAgentCursor(quartzPoint: pt, clicked: true)
            }
            var beforePatch: FrameGate.Patch? = nil
            if let cg = prevCG, imgW > 0, imgH > 0 {
                let normPt = CGPoint(x: x / Double(imgW), y: y / Double(imgH))
                beforePatch = FrameGate.capturePatch(in: cg, normalizedPoint: normPt)
                clickVerificationBeforePatch = beforePatch
            }
            var bgIdentity: DesktopSafety.ProcessIdentity? = nil
            if let pidVal = intVal(action["pid"]), pidVal > 0 {
                bgIdentity = DesktopSafety.ProcessIdentity.capture(pid: pid_t(pidVal))
            }
            let bgWid = intVal(action["windowId"]).map { CGWindowID($0) }
            outcome = DesktopActuator.shared.click(
                at: pt,
                button: (action["button"] as? String) ?? "left",
                clicks: intVal(action["clicks"]) ?? 1,
                mode: mode,
                backgroundIdentity: bgIdentity,
                backgroundWindowId: bgWid,
                toctouBeforePatch: beforePatch,
                displayId: displayId,
                allowSensitiveApp: allowSensitive,
                expectedApp: lastObservedFrontmostApp
            )

        case "hover":
            guard let x = num(action["x"]), let y = num(action["y"]) else {
                return ["ok": false, "error": "hover requires numeric x and y"]
            }
            let pt = DesktopActuator.imageToScreenPoint(x: x, y: y, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
            outcome = DesktopActuator.shared.hover(at: pt, mode: mode)

        case "drag":
            guard let x1 = num(action["x"]), let y1 = num(action["y"]),
                  let x2 = num(action["toX"] ?? action["endX"]), let y2 = num(action["toY"] ?? action["endY"]) else {
                return ["ok": false, "error": "drag requires x, y, toX, toY"]
            }
            let p1 = DesktopActuator.imageToScreenPoint(x: x1, y: y1, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
            let p2 = DesktopActuator.imageToScreenPoint(x: x2, y: y2, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
            outcome = DesktopActuator.shared.drag(from: p1, to: p2, mode: mode, allowSensitiveApp: allowSensitive)

        case "path":
            guard let rawPts = action["points"] as? [[String: Any]], rawPts.count >= 2 else {
                return ["ok": false, "error": "path requires points array with at least 2 {x, y} entries"]
            }
            let pts: [CGPoint] = rawPts.compactMap { entry in
                guard let px = num(entry["x"]), let py = num(entry["y"]) else { return nil }
                return DesktopActuator.imageToScreenPoint(x: px, y: py, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
            }
            outcome = DesktopActuator.shared.drawPath(points: pts, mode: mode, allowSensitiveApp: allowSensitive)

        case "type":
            let text = (action["text"] as? String) ?? ""
            let targetPid = intVal(action["pid"]).map { pid_t($0) }
            outcome = DesktopActuator.shared.typeText(text, mode: mode, targetPid: targetPid, allowSensitiveApp: allowSensitive, expectedApp: lastObservedFrontmostApp)

        case "key":
            let key = (action["key"] as? String) ?? ""
            let mods = (action["modifiers"] as? [String]) ?? []
            let targetPid = intVal(action["pid"]).map { pid_t($0) }
            outcome = DesktopActuator.shared.pressKey(key: key, modifiers: mods, mode: mode, targetPid: targetPid, allowSensitiveApp: allowSensitive, expectedApp: lastObservedFrontmostApp)

        case "hold":
            let key = (action["key"] as? String) ?? ""
            let secs = num(action["seconds"]) ?? 0.5
            let mods = (action["modifiers"] as? [String]) ?? []
            outcome = DesktopActuator.shared.holdKey(key: key, seconds: secs, modifiers: mods, mode: mode, allowSensitiveApp: allowSensitive)

        case "scroll":
            let dir = (action["direction"] as? String) ?? "down"
            let amt = intVal(action["amount"]) ?? 10
            var pt: CGPoint? = nil
            if let x = num(action["x"]), let y = num(action["y"]) {
                pt = DesktopActuator.imageToScreenPoint(x: x, y: y, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
            }
            outcome = DesktopActuator.shared.scroll(direction: dir, amount: amt, at: pt, mode: mode)

        case "open":
            let target = (action["target"] as? String) ?? ""
            outcome = DesktopActuator.shared.openTarget(target, mode: mode)

        case "window":
            guard let rx = num(action["x"]), let ry = num(action["y"]),
                  let rw = num(action["width"]), let rh = num(action["height"]) else {
                return ["ok": false, "error": "window requires x, y, width, height"]
            }
            // Convert image-pixel rectangle to Quartz global screen points.
            let p1 = DesktopActuator.imageToScreenPoint(x: rx, y: ry, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
            let p2 = DesktopActuator.imageToScreenPoint(x: rx + rw, y: ry + rh, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
            let screenRect = CGRect(x: p1.x, y: p1.y, width: max(120, p2.x - p1.x), height: max(80, p2.y - p1.y))
            outcome = DesktopActuator.shared.placeWindow(appName: action["app"] as? String, rect: screenRect, mode: mode, allowSensitiveApp: allowSensitive)

        case "ax_action":
            if mode == .guide {
                return ["ok": false, "error": "GUIDE_MODE_READONLY: ax_action blocked in Guide mode"]
            }
            guard let axAction = action["axAction"] as? String else {
                return ["ok": false, "error": "ax_action requires ref and axAction"]
            }
            let resolvedPid: Int?
            let resolvedPath: String?
            if let refDict = action["ref"] as? [String: Any] {
                resolvedPid = intVal(refDict["pid"])
                resolvedPath = refDict["path"] as? String
            } else if let refStr = action["ref"] as? String {
                // Accept canonical AGT-6 string ref "ax:<pid>:<path>"
                let parts = refStr.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
                if parts.count == 3 && parts[0] == "ax", let p = Int(parts[1]) {
                    resolvedPid = p
                    resolvedPath = String(parts[2])
                } else {
                    resolvedPid = nil
                    resolvedPath = nil
                }
            } else {
                resolvedPid = nil
                resolvedPath = nil
            }
            guard let pidInt = resolvedPid, let path = resolvedPath, !path.isEmpty else {
                return ["ok": false, "error": "ax_action requires ref.{pid,path} or 'ax:<pid>:<path>' and axAction"]
            }
            // Sensitive-app boundary: AX actions must obey the same denylist as HID
            // actions (Terminal, Keychain Access, password managers, System Settings).
            let targetApp = NSRunningApplication(processIdentifier: pid_t(pidInt))
            if let denied = DesktopActuator.validateModeAndTarget(
                action: "ax_action",
                mode: mode,
                targetBundleId: targetApp?.bundleIdentifier,
                targetAppName: targetApp?.localizedName,
                allowSensitiveApp: allowSensitive
            ) {
                outcome = denied
            } else {
                let expect = action["expect"] as? [String: Any]
                let res = AccessibilityEngine.shared.act(
                    pid: pid_t(pidInt),
                    path: path,
                    action: axAction,
                    value: action["value"] as? String,
                    expectRole: expect?["role"] as? String,
                    expectSubrole: expect?["subrole"] as? String,
                    expectTitle: expect?["title"] as? String
                )
                outcome = DesktopActuator.ActionOutcome(ok: res.ok, note: res.note, error: res.error, blockedByPolicy: false)
            }

        default:
            return ["ok": false, "error": "Unsupported desktop-live action '\(name)'"]
        }

        guard outcome.ok else {
            var errObj: [String: Any] = ["ok": false, "error": outcome.error ?? "Action failed"]
            if let note = outcome.note { errObj["actionNote"] = note }
            if outcome.blockedByPolicy { errObj["blockedByPolicy"] = true }
            return errObj
        }

        guard includeScreenshot else {
            var okObj: [String: Any] = ["ok": true]
            if let note = outcome.note { okObj["actionNote"] = note }
            return okObj
        }

        // Visual settle wait (~150-350ms typical) instead of fixed 600-1500ms sleep!
        let minDelay = (name == "open") ? 280 : 110
        let maxWait = (name == "open") ? 1400 : 900
        ScreenStreamManager.shared.waitForSettledFrame(
            preHash: preHash,
            displayId: displayId,
            minDelayMs: minDelay,
            settleMs: 170,
            maxWaitMs: maxWait
        )

        var payload = buildScreenshotPayload(captureDisplay: captureDisplay, actionNote: outcome.note)
        // Post-click local patch verification: tell the agent objectively
        // whether pixels around the clicked target actually responded!
        if let beforePatch = clickVerificationBeforePatch,
           let afterCG = lastFrameCGImage,
           let afterPatch = FrameGate.capturePatch(in: afterCG, normalizedPoint: beforePatch.centerNormalized) {
            payload["targetPatchChanged"] = !FrameGate.patchUnchanged(beforePatch, afterPatch)
        }
        return payload
    }

    private func handleAnnotateCommand(_ action: [String: Any]) -> [String: Any] {
        let op = ((action["op"] as? String) ?? (action["kind"] as? String) ?? "circle").lowercased()
        if op == "clear" {
            AnnotationOverlayController.shared.clearAll()
            return ["ok": true, "cleared": true]
        }
        if op == "erase", let id = action["id"] as? String, !id.isEmpty {
            AnnotationOverlayController.shared.removeMark(id: id)
            return ["ok": true, "erased": id]
        }
        if op == "check", let id = action["id"] as? String, let idx = intVal(action["index"]) {
            AnnotationOverlayController.shared.checkChecklistItem(markId: id, itemIndex: idx, done: (action["done"] as? Bool) ?? true)
            return ["ok": true, "checked": idx]
        }

        let kind = ScreenAnnotation.Kind(rawValue: op) ?? .circle
        let bounds = lastFrameBounds
        let imgW = lastFrameImageWidth
        let imgH = lastFrameImageHeight
        let rx = num(action["x"]) ?? Double(imgW) / 2.0
        let ry = num(action["y"]) ?? Double(imgH) / 2.0
        let rw = num(action["width"]) ?? 64.0
        let rh = num(action["height"]) ?? 44.0
        let p1 = DesktopActuator.imageToScreenPoint(x: rx, y: ry, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
        let p2 = DesktopActuator.imageToScreenPoint(x: rx + rw, y: ry + rh, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
        let rect = CGRect(x: p1.x, y: p1.y, width: max(18, p2.x - p1.x), height: max(18, p2.y - p1.y))

        var endPt: CGPoint? = nil
        if let ex = num(action["toX"] ?? action["endX"]), let ey = num(action["toY"] ?? action["endY"]) {
            endPt = DesktopActuator.imageToScreenPoint(x: ex, y: ey, imageWidth: imgW, imageHeight: imgH, displayBounds: bounds)
        }
        let items: [ScreenAnnotation.ChecklistItem] = ((action["items"] as? [String]) ?? []).map {
            ScreenAnnotation.ChecklistItem(text: $0, done: false)
        }
        let id = (action["id"] as? String) ?? "ann_\(UUID().uuidString.prefix(8))"
        let ttl = num(action["ttlSeconds"]) ?? 15.0
        let mark = ScreenAnnotation(
            id: id,
            kind: kind,
            rect: rect,
            endPoint: endPt,
            text: action["text"] as? String,
            stepNumber: intVal(action["stepNumber"]),
            checklist: items,
            ttlSeconds: ttl
        )
        DigbyLiveHUD.shared.avoid(quartzRect: rect)
        AnnotationOverlayController.shared.addMark(mark)
        return ["ok": true, "id": id, "kind": kind.rawValue]
    }

    private func handleShowNumbersCommand(_ action: [String: Any]) -> [String: Any] {
        let ttl = num(action["ttlSeconds"]) ?? 14.0
        let snap = AccessibilityEngine.shared.captureTree()
        guard snap.ok else {
            return ["ok": false, "error": snap.status]
        }
        AnnotationOverlayController.shared.showNumbers(from: snap.elements, ttlSeconds: ttl)
        let badges: [[String: Any]] = snap.elements.prefix(48).enumerated().map { idx, el in
            [
                "number": idx + 1,
                "role": el.role,
                "label": el.title ?? el.description ?? el.role,
                "path": el.path,
            ]
        }
        return ["ok": true, "count": badges.count, "numbers": badges]
    }

    private func handleHudCommand(_ action: [String: Any]) -> [String: Any] {
        let op = ((action["op"] as? String) ?? "show").lowercased()
        switch op {
        case "hide":
            DigbyLiveHUD.shared.hide()
        case "working":
            let title = (action["title"] as? String) ?? "Working"
            DigbyLiveHUD.shared.show(phase: .working(title: title))
        case "listening":
            DigbyLiveHUD.shared.show(phase: .listening)
        case "reply":
            let text = (action["text"] as? String) ?? ""
            let streaming = (action["streaming"] as? Bool) ?? false
            let id = (action["id"] as? String) ?? UUID().uuidString
            DigbyLiveHUD.shared.pushReplyCapsule(id: id, text: text, streaming: streaming)
        case "restyle":
            let fs = num(action["fontSize"]).map { CGFloat($0) }
            let colorName = ((action["color"] as? String) ?? "").lowercased()
            let color: NSColor? = (colorName == "red") ? .systemRed : (colorName == "green") ? .systemGreen : (colorName == "cyan" || colorName == "blue") ? .systemCyan : (colorName == "yellow") ? .systemYellow : nil
            DigbyLiveHUD.shared.restyleLatestReply(color: color, fontSize: fs)
        default:
            DigbyLiveHUD.shared.show(phase: .idle)
        }
        return ["ok": true, "op": op]
    }

    private func handleApprovalCommand(_ action: [String: Any]) -> [String: Any] {
        let title = (action["title"] as? String) ?? "Confirm action"
        let detail = (action["detail"] as? String) ?? "Allow Digby to perform this action?"
        let targetLabel = action["targetLabel"] as? String
        let timeout = num(action["timeoutSeconds"]) ?? 24.0

        var preview: NSImage? = nil
        if let cg = lastFrameCGImage, let x = num(action["x"]), let y = num(action["y"]),
           lastFrameImageWidth > 0, lastFrameImageHeight > 0 {
            let norm = CGPoint(x: x / Double(lastFrameImageWidth), y: y / Double(lastFrameImageHeight))
            preview = ApprovalCardController.makeTargetCropPreview(from: cg, normalizedPoint: norm)
        }

        let sem = DispatchSemaphore(value: 0)
        var approved = false
        let req = ApprovalRequest(
            title: title,
            detail: detail,
            targetLabel: targetLabel,
            previewImage: preview,
            timeoutSeconds: timeout
        )
        ApprovalCardController.shared.prompt(req) { decision in
            approved = decision
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + max(6.0, timeout + 2.0))
        return ["ok": true, "approved": approved]
    }

    private func buildScreenshotPayload(captureDisplay: Any?, actionNote: String?) -> [String: Any] {
        let frame = ScreenStreamManager.shared.captureRedactedFrame(captureDisplay: captureDisplay)
        guard frame.ok, let b64 = frame.jpegBase64 else {
            if frame.heldReason != nil {
                lastFrameGeneration += 1
                lastStateId = ""
                lastFrameHeldBySecureField = true
            }
            var err: [String: Any] = [
                "ok": false,
                "error": frame.error ?? "Capture failed",
                "displayId": Int(frame.displayId),
                "displayIndex": frame.displayIndex,
                "displayCount": frame.displayCount,
                "displayName": frame.displayName,
                "frameGeneration": lastFrameGeneration,
            ]
            if let held = frame.heldReason { err["heldReason"] = held }
            return err
        }

        lastFrameGeneration += 1
        let stateId = String(format: "obs_%d_%08llx", lastFrameGeneration, frame.pixelHash & 0xFFFF_FFFF)
        lastStateId = stateId
        lastFrameHeldBySecureField = false
        lastFrameBounds = frame.displayBounds
        lastFrameDisplayId = frame.displayId
        lastFrameImageWidth = frame.imageWidth
        lastFrameImageHeight = frame.imageHeight
        lastFrameCGImage = frame.cgImage
        lastFrameJPEGData = frame.jpegData
        lastFrameHash = frame.pixelHash

        let scaleX = frame.displayBounds.width > 0 ? Double(frame.imageWidth) / Double(frame.displayBounds.width) : 1.0
        let scaleY = frame.displayBounds.height > 0 ? Double(frame.imageHeight) / Double(frame.displayBounds.height) : 1.0

        let axSnap = AccessibilityEngine.shared.captureTree()
        let elementsJSON: [[String: Any]] = axSnap.ok
            ? axSnap.elements.map { $0.toJSON(displayOrigin: frame.displayBounds.origin, scaleX: scaleX, scaleY: scaleY) }
            : []

        var payload: [String: Any] = [
            "ok": true,
            "screenshotBase64": b64,
            "stateId": stateId,
            "frameGeneration": lastFrameGeneration,
            "imageWidth": frame.imageWidth,
            "imageHeight": frame.imageHeight,
            "screenWidth": Int(round(frame.displayBounds.width)),
            "screenHeight": Int(round(frame.displayBounds.height)),
            "screenOriginX": Int(round(frame.displayBounds.origin.x)),
            "screenOriginY": Int(round(frame.displayBounds.origin.y)),
            "displayId": Int(frame.displayId),
            "displayIndex": frame.displayIndex,
            "displayCount": frame.displayCount,
            "displayName": frame.displayName,
            "displays": frame.displays.map { $0.toJSON() },
            "elementSource": "ax",
            "elements": elementsJSON,
            "axStatus": axSnap.status,
            "redactedSecureFields": frame.redactedCount,
            "driver": "macos-native",
        ]
        if let app = frame.frontmostApp {
            payload["frontmostApp"] = app
            setLastObservedFrontmostApp(app)
        }
        if !axSnap.appName.isEmpty { payload["axApp"] = axSnap.appName }
        if let win = frame.frontmostWindow { payload["frontmostWindow"] = win }
        if let wf = frame.frontmostWindowFrame {
            payload["frontmostWindowFrame"] = [
                "x": Double(wf.origin.x),
                "y": Double(wf.origin.y),
                "w": Double(wf.size.width),
                "h": Double(wf.size.height),
            ]
        }
        if let pd = frame.pointerDisplayId { payload["pointerDisplayId"] = Int(pd) }
        if let idle = frame.hidIdleSeconds { payload["hidIdleSeconds"] = idle }
        if let note = actionNote, !note.isEmpty { payload["actionNote"] = note }
        return payload
    }

    private func num(_ raw: Any?) -> Double? {
        if let d = raw as? Double, d.isFinite { return d }
        if let n = raw as? NSNumber {
            let d = n.doubleValue
            return d.isFinite ? d : nil
        }
        return nil
    }

    private func intVal(_ raw: Any?) -> Int? {
        if let i = raw as? Int { return i }
        if let n = raw as? NSNumber { return n.intValue }
        return nil
    }
}
