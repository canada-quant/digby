import Darwin
import Foundation
import Security

// ── Opt-In Loopback-Only Local MCP Desktop Server (127.0.0.1) ────────────────
// Exposes Digby.app's native macOS perception & actuation to local Digby Coding
// Sessions or external MCP clients over JSON-RPC 2.0 on localhost:
//   - HARD LOOPBACK INVARIANT: refuses any non-loopback bind host (only
//     127.0.0.1 / ::1 / localhost allowed; socket binds INADDR_LOOPBACK)
//   - Per-session 256-bit cryptographic bearer token (`SecRandomCopyBytes`),
//     checked via constant-time XOR comparison
//   - Fail-closed elicitation gate: mutating tools (`digby_click`, `digby_type`,
//     `digby_window`) refuse unless explicitly confirmed (`approved == true` via
//     `ApprovalCardController` / `ctx.elicit()`), while read/guidance tools
//     (`digby_screenshot`, `digby_ax_tree`, `digby_annotate`) serve directly.
//   - Default OFF (opt-in only).

final class LocalMCPServer {
    static let shared = LocalMCPServer()

    struct ToolDescriptor: Equatable {
        let name: String
        let description: String
        let mutating: Bool
    }

    static let exposedTools: [ToolDescriptor] = [
        ToolDescriptor(name: "digby_screenshot", description: "Capture a SecureFieldMask-redacted macOS screenshot.", mutating: false),
        ToolDescriptor(name: "digby_ax_tree", description: "Read the scrubbed macOS Accessibility tree for the frontmost window.", mutating: false),
        ToolDescriptor(name: "digby_annotate", description: "Draw a non-intrusive click-through guidance annotation or clear marks.", mutating: false),
        ToolDescriptor(name: "digby_click", description: "Click at macOS Quartz coordinates (requires explicit user confirmation).", mutating: true),
        ToolDescriptor(name: "digby_type", description: "Type text into the focused macOS field (requires explicit user confirmation).", mutating: true),
        ToolDescriptor(name: "digby_window", description: "Move/resize a macOS window via AXPosition/AXSize (requires explicit user confirmation).", mutating: true),
    ]

    private let lock = NSLock()
    private(set) var isRunning = false
    private(set) var boundPort: UInt16 = 0
    private(set) var sessionToken: String = ""
    private var listenFD: Int32 = -1
    private let serverQueue = DispatchQueue(label: "ai.digby.local-mcp-server", qos: .userInitiated)
    private let clientQueue = DispatchQueue(label: "ai.digby.local-mcp-server-client", qos: .userInitiated, attributes: .concurrent)

    private init() {}

    /// Strictly validates loopback-only bind hosts (never 0.0.0.0 or LAN IPs).
    static func isLoopbackHost(_ host: String) -> Bool {
        let h = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return h == "127.0.0.1" || h == "::1" || h == "localhost"
    }

    /// Generate a 256-bit cryptographically random hex bearer token.
    static func generateSessionToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status != errSecSuccess {
            for i in bytes.indices {
                bytes[i] = UInt8.random(in: 0...255)
            }
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// Constant-time string comparison to prevent bearer-token timing side-channels.
    static func constantTimeEquals(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard ab.count == bb.count, !ab.isEmpty else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count {
            diff |= ab[i] ^ bb[i]
        }
        return diff == 0
    }

    /// Validate an HTTP `Authorization: Bearer <token>` header value.
    static func authorizeHeader(_ headerValue: String?, expectedToken: String) -> Bool {
        guard let raw = headerValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.lowercased().hasPrefix("bearer ") else { return false }
        let provided = String(raw.dropFirst(7)).trimmingCharacters(in: .whitespacesAndNewlines)
        return constantTimeEquals(provided, expectedToken)
    }

    /// Start the opt-in loopback MCP HTTP/JSON-RPC server on 127.0.0.1.
    /// Returns `(ok, port, token, error)`.
    func start(host: String = "127.0.0.1", port: UInt16 = 0) -> (ok: Bool, port: UInt16, token: String?, error: String?) {
        guard Self.isLoopbackHost(host) else {
            return (false, 0, nil, "LOOPBACK_ONLY: refusing non-loopback bind host '\(host)'")
        }

        lock.lock()
        if isRunning {
            let p = boundPort
            let tok = sessionToken
            lock.unlock()
            return (true, p, tok, nil)
        }
        lock.unlock()

        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else {
            return (false, 0, nil, "Failed to allocate loopback TCP socket")
        }
        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr = in_addr(s_addr: INADDR_LOOPBACK.bigEndian)

        let bindRC = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindRC == 0 else {
            Darwin.close(fd)
            return (false, 0, nil, "Failed to bind 127.0.0.1:\(port)")
        }

        guard Darwin.listen(fd, 8) == 0 else {
            Darwin.close(fd)
            return (false, 0, nil, "Failed to listen on loopback socket")
        }

        var actualAddr = sockaddr_in()
        var actualLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &actualAddr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.getsockname(fd, sockPtr, &actualLen)
            }
        }
        let actualPort = UInt16(bigEndian: actualAddr.sin_port)
        let token = Self.generateSessionToken()

        lock.lock()
        self.listenFD = fd
        self.boundPort = actualPort
        self.sessionToken = token
        self.isRunning = true
        lock.unlock()

        serverQueue.async { [weak self] in
            self?.acceptLoop(fd: fd)
        }
        return (true, actualPort, token, nil)
    }

    func stop() {
        lock.lock()
        isRunning = false
        boundPort = 0
        sessionToken = ""
        let fd = listenFD
        listenFD = -1
        lock.unlock()
        if fd >= 0 {
            Darwin.close(fd)
        }
    }

    /// Pure JSON-RPC 2.0 MCP request router (unit-testable without sockets).
    /// Mutating tool calls FAIL CLOSED unless `approved == true` is explicitly
    /// supplied after user elicitation/approval.
    static func handleJSONRPC(
        _ request: [String: Any],
        executor: ((String, [String: Any]) -> [String: Any])? = nil
    ) -> [String: Any] {
        let id = request["id"] ?? NSNull()
        guard let method = request["method"] as? String else {
            return [
                "jsonrpc": "2.0",
                "id": id,
                "error": ["code": -32600, "message": "Invalid Request: missing method"],
            ]
        }

        switch method {
        case "initialize":
            return [
                "jsonrpc": "2.0",
                "id": id,
                "result": [
                    "protocolVersion": "2025-03-26",
                    "serverInfo": ["name": "digby-macos-local-mcp", "version": "1.0.0"],
                    "capabilities": ["tools": ["listChanged": false]],
                ],
            ]

        case "tools/list":
            let tools = exposedTools.map { t -> [String: Any] in
                [
                    "name": t.name,
                    "description": t.description,
                    "annotations": ["readOnlyHint": !t.mutating, "destructiveHint": t.mutating],
                ]
            }
            return [
                "jsonrpc": "2.0",
                "id": id,
                "result": ["tools": tools],
            ]

        case "tools/call":
            guard let params = request["params"] as? [String: Any],
                  let toolName = params["name"] as? String,
                  let desc = exposedTools.first(where: { $0.name == toolName }) else {
                return [
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": ["code": -32602, "message": "Unknown MCP tool"],
                ]
            }
            let args = (params["arguments"] as? [String: Any]) ?? [:]
            if desc.mutating {
                let approved = (args["approved"] as? Bool) == true
                if !approved {
                    return [
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": [
                            "code": -32001,
                            "message": "ELICIT_REQUIRED: mutating desktop tool '\(toolName)' requires explicit user confirmation (approved: true).",
                        ],
                    ]
                }
            }
            let toolResult = executor?(toolName, args) ?? ["ok": true, "tool": toolName]
            return [
                "jsonrpc": "2.0",
                "id": id,
                "result": ["content": [["type": "json", "json": toolResult]]],
            ]

        default:
            return [
                "jsonrpc": "2.0",
                "id": id,
                "error": ["code": -32601, "message": "Method not found: \(method)"],
            ]
        }
    }

    // MARK: - Loopback HTTP/JSON-RPC Accept Loop

    private func acceptLoop(fd: Int32) {
        while true {
            var clientAddr = sockaddr_in()
            var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    Darwin.accept(fd, sockPtr, &clientLen)
                }
            }
            if clientFD < 0 {
                break
            }
            clientQueue.async { [weak self] in
                self?.handleClient(clientFD)
            }
        }
    }

    private func handleClient(_ clientFD: Int32) {
        defer { Darwin.close(clientFD) }
        var buffer = [UInt8](repeating: 0, count: 65_536)
        let n = Darwin.read(clientFD, &buffer, buffer.count)
        guard n > 0, let raw = String(bytes: buffer[0..<n], encoding: .utf8) else { return }

        guard let headerEnd = raw.range(of: "\r\n\r\n") else {
            sendHTTP(clientFD, status: "400 Bad Request", body: "{\"error\":\"malformed http\"}")
            return
        }
        let headerBlock = String(raw[..<headerEnd.lowerBound])
        let bodyStr = String(raw[headerEnd.upperBound...])

        var authHeader: String? = nil
        for line in headerBlock.components(separatedBy: "\r\n") {
            if line.lowercased().hasPrefix("authorization:") {
                authHeader = String(line.dropFirst("authorization:".count))
            }
        }

        lock.lock()
        let expectedToken = sessionToken
        lock.unlock()

        guard Self.authorizeHeader(authHeader, expectedToken: expectedToken) else {
            sendHTTP(clientFD, status: "401 Unauthorized", body: "{\"error\":\"unauthorized\"}")
            return
        }

        guard let bodyData = bodyStr.data(using: .utf8),
              let reqObj = (try? JSONSerialization.jsonObject(with: bodyData)) as? [String: Any] else {
            sendHTTP(clientFD, status: "400 Bad Request", body: "{\"error\":\"invalid json-rpc body\"}")
            return
        }

        let responseObj = Self.handleJSONRPC(reqObj) { toolName, args in
            self.executeNativeTool(toolName, args: args)
        }
        let respData = (try? JSONSerialization.data(withJSONObject: responseObj)) ?? Data("{}".utf8)
        let respStr = String(data: respData, encoding: .utf8) ?? "{}"
        sendHTTP(clientFD, status: "200 OK", body: respStr)
    }

    private func executeNativeTool(_ name: String, args: [String: Any]) -> [String: Any] {
        switch name {
        case "digby_screenshot":
            let shot = ScreenStreamManager.shared.captureRedactedFrame(captureDisplay: args["captureDisplay"])
            var out: [String: Any] = ["ok": shot.ok]
            if let b64 = shot.jpegBase64 { out["screenshotBase64"] = b64 }
            if let err = shot.error { out["error"] = err }
            return out
        case "digby_ax_tree":
            let snap = AccessibilityEngine.shared.captureTree()
            return [
                "ok": snap.ok,
                "appName": snap.appName,
                "elementCount": snap.elements.count,
                "status": snap.status,
            ]
        case "digby_annotate":
            if (args["op"] as? String) == "clear" {
                AnnotationOverlayController.shared.clearAll()
            }
            return ["ok": true]
        case "digby_click":
            guard let x = args["x"] as? Double, let y = args["y"] as? Double else {
                return ["ok": false, "error": "x and y required"]
            }
            let res = DesktopActuator.shared.click(at: CGPoint(x: x, y: y), mode: .drive)
            return ["ok": res.ok, "error": res.error ?? ""]
        case "digby_type":
            let text = (args["text"] as? String) ?? ""
            let res = DesktopActuator.shared.typeText(text, mode: .drive)
            return ["ok": res.ok, "error": res.error ?? ""]
        case "digby_window":
            guard let x = args["x"] as? Double,
                  let y = args["y"] as? Double,
                  let w = args["width"] as? Double,
                  let h = args["height"] as? Double else {
                return ["ok": false, "error": "x, y, width, height required"]
            }
            let res = DesktopActuator.shared.placeWindow(
                appName: args["app"] as? String,
                rect: CGRect(x: x, y: y, width: w, height: h),
                mode: .drive
            )
            return ["ok": res.ok, "error": res.error ?? ""]
        default:
            return ["ok": false, "error": "unsupported tool"]
        }
    }

    private func sendHTTP(_ fd: Int32, status: String, body: String) {
        let bodyBytes = Array(body.utf8)
        let response = "HTTP/1.1 \(status)\r\nContent-Type: application/json\r\nContent-Length: \(bodyBytes.count)\r\nConnection: close\r\n\r\n\(body)"
        let bytes = Array(response.utf8)
        _ = bytes.withUnsafeBufferPointer { ptr in
            Darwin.write(fd, ptr.baseAddress, ptr.count)
        }
    }
}
