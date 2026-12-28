import CoreGraphics
import CryptoKit
import Foundation

// ── Local MLX / Stdio VLM Grounding Bridge ──────────────────────────────────
// Optional local stdio JSON-lines grounding client for Ghost Mode and self-
// hosted Apple Silicon setups:
//   - Spawns user-configured local command via `minimalChildEnv()` (zero
//     inherited API keys or cloud auth tokens)
//   - Maintains an LRU cache keyed by `(SHA-256(frameJPEG), normalizedQuery)`
//     so repeat queries over an unchanged frame resolve in < 1 ms
//   - Strictly honors `{"not_found": true}` refusal and projects `[0, 1000]`
//     normalized coordinates cleanly into screenshot pixels.

enum LocalGroundingResult: Equatable {
    case point(x: Double, y: Double, confidence: Double?)
    case notFound(reason: String?)

    /// Parse raw JSON stdout line from a local VLM grounder (`{"not_found": true}`,
    /// `{"x": 500, "y": 250}` in `[0,1000]` normalized space, or pixel space when
    /// `coordinateSpace == "pixels"`).
    static func parse(_ rawLine: String, imageWidth: Int, imageHeight: Int) -> LocalGroundingResult {
        let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return .notFound(reason: "Malformed local grounder response")
        }
        if (obj["not_found"] as? Bool) == true || (obj["notFound"] as? Bool) == true {
            return .notFound(reason: obj["reason"] as? String)
        }
        let rawX = (obj["x"] as? Double) ?? (obj["x"] as? Int).map(Double.init)
        let rawY = (obj["y"] as? Double) ?? (obj["y"] as? Int).map(Double.init)
        guard let xVal = rawX, let yVal = rawY, xVal.isFinite, yVal.isFinite else {
            return .notFound(reason: "Missing coordinates")
        }
        let space = ((obj["coordinateSpace"] as? String) ?? "normalized_1000").lowercased()
        let conf = (obj["confidence"] as? Double) ?? (obj["score"] as? Double)

        let px: Double
        let py: Double
        if space == "pixels" {
            px = max(0, min(Double(imageWidth), xVal))
            py = max(0, min(Double(imageHeight), yVal))
        } else {
            // Default [0, 1000] normalized coordinate space
            let clampedX = max(0.0, min(1000.0, xVal))
            let clampedY = max(0.0, min(1000.0, yVal))
            px = (clampedX / 1000.0) * Double(imageWidth)
            py = (clampedY / 1000.0) * Double(imageHeight)
        }
        return .point(x: px, y: py, confidence: conf)
    }
}

final class LocalGroundingBridge {
    static let shared = LocalGroundingBridge()

    private let lock = NSLock()
    private var cacheOrder: [String] = []
    private var cache: [String: LocalGroundingResult] = [:]
    private let maxCacheEntries = 64

    private init() {}

    static func cacheKey(frameData: Data, query: String) -> String {
        let digest = SHA256.hash(data: frameData)
        let hashHex = digest.map { String(format: "%02x", $0) }.joined()
        let normQ = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return "\(hashHex)::\(normQ)"
    }

    func lookupCache(frameData: Data, query: String) -> LocalGroundingResult? {
        let key = Self.cacheKey(frameData: frameData, query: query)
        lock.lock()
        defer { lock.unlock() }
        return cache[key]
    }

    func storeCache(frameData: Data, query: String, result: LocalGroundingResult) {
        let key = Self.cacheKey(frameData: frameData, query: query)
        lock.lock()
        if cache[key] == nil {
            cacheOrder.append(key)
        }
        cache[key] = result
        while cacheOrder.count > maxCacheEntries {
            let oldest = cacheOrder.removeFirst()
            cache.removeValue(forKey: oldest)
        }
        lock.unlock()
    }

    func clearCache() {
        lock.lock()
        cache.removeAll(keepingCapacity: false)
        cacheOrder.removeAll(keepingCapacity: false)
        lock.unlock()
    }

    /// Invoke an explicitly configured local stdio grounding command with
    /// `minimalChildEnv()` (never inheriting cloud tokens) and SHA-256 caching.
    func ground(
        commandLine: String,
        frameJPEG: Data,
        query: String,
        imageWidth: Int,
        imageHeight: Int
    ) -> LocalGroundingResult {
        let cmd = commandLine.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cmd.isEmpty else {
            return .notFound(reason: "No local grounding command configured")
        }
        if let hit = lookupCache(frameData: frameJPEG, query: query) {
            return hit
        }

        let parts = cmd.split(whereSeparator: \.isWhitespace).map(String.init)
        guard let exe = parts.first, FileManager.default.isExecutableFile(atPath: exe) else {
            return .notFound(reason: "Local grounding executable not found")
        }

        let reqObj: [String: Any] = [
            "query": query,
            "imageBase64": frameJPEG.base64EncodedString(),
            "imageWidth": imageWidth,
            "imageHeight": imageHeight,
        ]
        guard var reqData = try? JSONSerialization.data(withJSONObject: reqObj) else {
            return .notFound(reason: "Failed to encode grounding request")
        }
        reqData.append(0x0A)

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: exe)
        proc.arguments = Array(parts.dropFirst())
        proc.environment = [
            "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            "TMPDIR": NSTemporaryDirectory(),
            "HOME": ProcessInfo.processInfo.environment["HOME"] ?? NSTemporaryDirectory(),
        ]
        let inPipe = Pipe()
        let outPipe = Pipe()
        proc.standardInput = inPipe
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice

        do {
            try proc.run()
            inPipe.fileHandleForWriting.write(reqData)
            try? inPipe.fileHandleForWriting.close()
            proc.waitUntilExit()
            let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
            let outLine = String(data: outData, encoding: .utf8)?
                .split(separator: "\n")
                .first
                .map(String.init) ?? ""
            let parsed = LocalGroundingResult.parse(outLine, imageWidth: imageWidth, imageHeight: imageHeight)
            storeCache(frameData: frameJPEG, query: query, result: parsed)
            return parsed
        } catch {
            return .notFound(reason: "Local grounder failed: \(error.localizedDescription)")
        }
    }
}
