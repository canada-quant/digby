import Cocoa
import CoreGraphics
import CoreImage
import CoreMedia
import Foundation
import ImageIO
import UniformTypeIdentifiers
#if canImport(ScreenCaptureKit)
import ScreenCaptureKit
#endif

// ── Native In-Process ScreenCaptureKit Stream & Redacted Frame Pipeline ──────
// Replaces subprocess `screencapture` + `sips` with an in-process bounded
// ScreenCaptureKit SCStream (macOS 13+, falling back to CGDisplayCreateImage
// on macOS 12) that:
//   - Follows the active display (multi-display safe) and reports full topology
//   - Excludes Digby.app windows from captures via SCContentFilter
//   - Runs SecureFieldMask fail-closed redaction BEFORE JPEG encoding
//   - Supports visual settle waiting (`waitForSettledFrame`) instead of blind
//     600–1500ms sleeps, plus 16×10 TOCTOU patch snapshots for DesktopActuator

struct DisplayDescriptor {
    let id: CGDirectDisplayID
    let index: Int
    let name: String
    let bounds: CGRect
    let pixelWidth: Int
    let pixelHeight: Int
    let scale: Double

    func toJSON() -> [String: Any] {
        return [
            "id": Int(id),
            "index": index,
            "name": name,
            "x": Double(bounds.origin.x),
            "y": Double(bounds.origin.y),
            "width": Double(bounds.size.width),
            "height": Double(bounds.size.height),
            "pixelWidth": pixelWidth,
            "pixelHeight": pixelHeight,
            "scale": scale,
        ]
    }
}

struct CapturedScreenFrame {
    let ok: Bool
    let heldReason: String?
    let redactedCount: Int
    let jpegBase64: String?
    let imageWidth: Int
    let imageHeight: Int
    let displayId: CGDirectDisplayID
    let displayIndex: Int
    let displayCount: Int
    let displayName: String
    let displayBounds: CGRect
    let displays: [DisplayDescriptor]
    let frontmostApp: String?
    let frontmostWindow: String?
    let frontmostWindowFrame: CGRect?
    let pointerDisplayId: CGDirectDisplayID?
    let hidIdleSeconds: Double?
    let pixelHash: UInt64
    let cgImage: CGImage?
    let error: String?
    var jpegData: Data? = nil
}

final class ScreenStreamManager {
    static let shared = ScreenStreamManager()

    static let defaultMaxEdge: Int = 1280
    static let defaultJpegQuality: CGFloat = 0.72

    private let lock = NSLock()
    private var latestCGImage: CGImage?
    private var latestDisplayId: CGDirectDisplayID = CGMainDisplayID()
    private var latestDisplayBounds: CGRect = CGDisplayBounds(CGMainDisplayID())
    private var latestPixelHash: UInt64 = 0
    private var latestCapturedAt: TimeInterval = 0
    private var previousCGImage: CGImage?
    private var previousCapturedAt: TimeInterval = 0
    private var streamDriver: AnyObject?
    private let frameGate = FrameGate()
    private let ciContext = CIContext(options: [.cacheIntermediates: false])

    private init() {}

    // MARK: - Display Topology

    static func activeDisplays() -> [DisplayDescriptor] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else {
            let main = CGMainDisplayID()
            let b = CGDisplayBounds(main)
            let pw = CGDisplayPixelsWide(main)
            let ph = CGDisplayPixelsHigh(main)
            let scale = b.width > 0 ? Double(pw) / Double(b.width) : 1.0
            return [DisplayDescriptor(id: main, index: 1, name: "Main Display", bounds: b, pixelWidth: pw, pixelHeight: ph, scale: scale)]
        }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }

        // AppKit NSScreen.screens is main-thread-only; skip localized names when
        // queried from background computer-use queues to avoid Main Thread Checker
        // crashes and zero-deadlock with main-thread UI work.
        let nsScreens: [NSScreen] = Thread.isMainThread ? NSScreen.screens : []
        var result: [DisplayDescriptor] = []
        for (idx, did) in ids.prefix(Int(count)).enumerated() {
            let bounds = CGDisplayBounds(did)
            let pw = CGDisplayPixelsWide(did)
            let ph = CGDisplayPixelsHigh(did)
            let scale = bounds.width > 0 ? Double(pw) / Double(bounds.width) : 1.0
            var name = (did == CGMainDisplayID()) ? "Main Display" : "Display \(idx + 1)"
            for s in nsScreens {
                if let num = s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber,
                   CGDirectDisplayID(num.uint32Value) == did {
                    if !s.localizedName.isEmpty { name = s.localizedName }
                    break
                }
            }
            result.append(DisplayDescriptor(
                id: did,
                index: idx + 1,
                name: name,
                bounds: bounds,
                pixelWidth: pw,
                pixelHeight: ph,
                scale: scale
            ))
        }
        return result
    }

    static func displayUnderPointer() -> CGDirectDisplayID {
        let loc = CGEvent(source: nil)?.location ?? .zero
        var did: CGDirectDisplayID = CGMainDisplayID()
        var count: UInt32 = 0
        if CGGetDisplaysWithPoint(loc, 1, &did, &count) == .success, count > 0 {
            return did
        }
        return CGMainDisplayID()
    }

    static func resolveDisplay(captureDisplay: Any?, displays: [DisplayDescriptor]) -> DisplayDescriptor {
        if let idx = captureDisplay as? Int,
           let match = displays.first(where: { $0.index == idx || Int($0.id) == idx }) {
            return match
        }
        if let str = (captureDisplay as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !str.isEmpty {
            if let num = Int(str), let match = displays.first(where: { $0.index == num || Int($0.id) == num }) {
                return match
            }
            let lower = str.lowercased()
            if lower == "main" || lower == "primary", let m = displays.first(where: { $0.id == CGMainDisplayID() }) {
                return m
            }
            if let match = displays.first(where: { $0.name.lowercased().contains(lower) }) {
                return match
            }
        }
        let ptrDid = displayUnderPointer()
        if let match = displays.first(where: { $0.id == ptrDid }) {
            return match
        }
        return displays.first ?? DisplayDescriptor(
            id: CGMainDisplayID(),
            index: 1,
            name: "Main Display",
            bounds: CGDisplayBounds(CGMainDisplayID()),
            pixelWidth: CGDisplayPixelsWide(CGMainDisplayID()),
            pixelHeight: CGDisplayPixelsHigh(CGMainDisplayID()),
            scale: 1.0
        )
    }

    // MARK: - Stream Lifecycle (macOS 13+ ScreenCaptureKit)

    func ensureStreaming(displayId: CGDirectDisplayID? = nil) {
        #if canImport(ScreenCaptureKit)
        if #available(macOS 13.0, *) {
            guard CGPreflightScreenCaptureAccess() else { return }
            let targetId = displayId ?? Self.displayUnderPointer()
            lock.lock()
            let existing = streamDriver as? SCStreamDriver
            lock.unlock()
            if let existing = existing, existing.displayId == targetId, existing.isRunning {
                return
            }
            existing?.stop()
            let driver = SCStreamDriver(displayId: targetId) { [weak self] cgImage, did, bounds in
                self?.ingestStreamFrame(cgImage: cgImage, displayId: did, bounds: bounds)
            }
            lock.lock()
            streamDriver = driver
            lock.unlock()
            driver.start()
        }
        #endif
    }

    func stopStreaming() {
        #if canImport(ScreenCaptureKit)
        if #available(macOS 13.0, *) {
            lock.lock()
            let driver = streamDriver as? SCStreamDriver
            streamDriver = nil
            lock.unlock()
            driver?.stop()
        }
        #endif
        frameGate.reset()
    }

    private func ingestStreamFrame(cgImage: CGImage, displayId: CGDirectDisplayID, bounds: CGRect) {
        let now = ProcessInfo.processInfo.systemUptime
        let hash = FrameGate.exactPixelHash(cgImage)
        lock.lock()
        if let prev = latestCGImage, (now - latestCapturedAt) < 0.40 {
            previousCGImage = prev
            previousCapturedAt = latestCapturedAt
        }
        latestCGImage = cgImage
        latestDisplayId = displayId
        latestDisplayBounds = bounds
        latestPixelHash = hash
        latestCapturedAt = now
        lock.unlock()
    }

    /// Return the latest raw CGImage + display bounds for TOCTOU patch comparisons.
    func latestRawImage(for displayId: CGDirectDisplayID? = nil) -> (image: CGImage, bounds: CGRect, hash: UInt64)? {
        let targetId = displayId ?? Self.displayUnderPointer()
        lock.lock()
        let img = latestCGImage
        let did = latestDisplayId
        let b = latestDisplayBounds
        let h = latestPixelHash
        let ts = latestCapturedAt
        lock.unlock()
        if let img = img, did == targetId, (ProcessInfo.processInfo.systemUptime - ts) < 0.60 {
            return (img, b, h)
        }
        if let shot = CGDisplayCreateImage(targetId) {
            let bounds = CGDisplayBounds(targetId)
            return (shot, bounds, FrameGate.exactPixelHash(shot))
        }
        return nil
    }

    // MARK: - Visual Settle Wait (Replaces Blind 600-1500ms Sleeps)

    /// Wait at least `minDelayMs`, then poll until pixels BOTH change from `preHash`
    /// AND remain visually quiet for `settleMs`, bounded by `maxWaitMs`.
    func waitForSettledFrame(
        preHash: UInt64,
        displayId: CGDirectDisplayID,
        minDelayMs: Int = 110,
        settleMs: Int = 180,
        maxWaitMs: Int = 1100
    ) {
        let start = ProcessInfo.processInfo.systemUptime
        let minDelaySec = Double(max(0, minDelayMs)) / 1000.0
        let settleSec = Double(max(40, settleMs)) / 1000.0
        let maxWaitSec = Double(max(minDelayMs, maxWaitMs)) / 1000.0

        if minDelaySec > 0 {
            Thread.sleep(forTimeInterval: minDelaySec)
        }

        var lastHash: UInt64 = preHash
        var sawChange = false
        var stableSince = ProcessInfo.processInfo.systemUptime

        while (ProcessInfo.processInfo.systemUptime - start) < maxWaitSec {
            guard let snap = latestRawImage(for: displayId) else { break }
            let now = ProcessInfo.processInfo.systemUptime
            if snap.hash != preHash {
                sawChange = true
            }
            if snap.hash != lastHash {
                lastHash = snap.hash
                stableSince = now
            } else if sawChange && (now - stableSince) >= settleSec {
                return
            }
            Thread.sleep(forTimeInterval: 0.04)
        }
    }

    // MARK: - Redacted Frame Capture

    func captureRedactedFrame(
        captureDisplay: Any? = nil,
        maxEdge: Int = ScreenStreamManager.defaultMaxEdge,
        jpegQuality: CGFloat = ScreenStreamManager.defaultJpegQuality,
        enforceSecureMask: Bool = true
    ) -> CapturedScreenFrame {
        let displays = Self.activeDisplays()
        let target = Self.resolveDisplay(captureDisplay: captureDisplay, displays: displays)
        let pointerDid = Self.displayUnderPointer()
        let frontApp = NSWorkspace.shared.frontmostApplication
        let frontName = frontApp?.localizedName
        let frontPid = frontApp?.processIdentifier

        // Kick off continuous stream on this display for subsequent zero-latency grabs.
        ensureStreaming(displayId: target.id)

        // Grab latest fresh frame (or synchronous single-shot fallback if stream warming up).
        var rawImage: CGImage? = nil
        var rawHash: UInt64 = 0
        lock.lock()
        if let img = latestCGImage,
           latestDisplayId == target.id,
           (ProcessInfo.processInfo.systemUptime - latestCapturedAt) < 0.30 {
            rawImage = img
            rawHash = latestPixelHash
        }
        lock.unlock()

        if rawImage == nil {
            if let shot = CGDisplayCreateImage(target.id) {
                rawImage = shot
                rawHash = FrameGate.exactPixelHash(shot)
            }
        }

        guard let baseImage = rawImage else {
            return CapturedScreenFrame(
                ok: false, heldReason: nil, redactedCount: 0, jpegBase64: nil,
                imageWidth: 0, imageHeight: 0,
                displayId: target.id, displayIndex: target.index,
                displayCount: displays.count, displayName: target.name,
                displayBounds: target.bounds, displays: displays,
                frontmostApp: frontName, frontmostWindow: nil, frontmostWindowFrame: nil,
                pointerDisplayId: pointerDid, hidIdleSeconds: Self.hidIdleSeconds(),
                pixelHash: 0, cgImage: nil,
                error: "Screen Recording capture returned no image — grant Screen Recording to Digby in System Settings."
            )
        }

        // Fail-closed password field redaction BEFORE downscaling or JPEG encoding.
        var workingImage = baseImage
        var redactedCount = 0
        if enforceSecureMask {
            switch SecureFieldMask.shared.verdict(for: .screen(frontPid: frontPid)) {
            case .hold(let reason):
                return CapturedScreenFrame(
                    ok: false,
                    heldReason: reason.rawValue,
                    redactedCount: 0,
                    jpegBase64: nil,
                    imageWidth: 0,
                    imageHeight: 0,
                    displayId: target.id,
                    displayIndex: target.index,
                    displayCount: displays.count,
                    displayName: target.name,
                    displayBounds: target.bounds,
                    displays: displays,
                    frontmostApp: frontName,
                    frontmostWindow: nil,
                    frontmostWindowFrame: nil,
                    pointerDisplayId: pointerDid,
                    hidIdleSeconds: Self.hidIdleSeconds(),
                    pixelHash: rawHash,
                    cgImage: nil,
                    error: "FRAME_HELD: \(reason.overlayMessage)"
                )
            case .mask(let rects):
                if !rects.isEmpty {
                    guard let masked = SecureFieldMask.shared.blackout(
                        cgImage: baseImage,
                        displayBounds: target.bounds,
                        rects: rects,
                        padding: 2.0
                    ) else {
                        return CapturedScreenFrame(
                            ok: false, heldReason: "Failed to composite secure field mask",
                            redactedCount: 0, jpegBase64: nil,
                            imageWidth: 0, imageHeight: 0,
                            displayId: target.id, displayIndex: target.index,
                            displayCount: displays.count, displayName: target.name,
                            displayBounds: target.bounds, displays: displays,
                            frontmostApp: frontName, frontmostWindow: nil, frontmostWindowFrame: nil,
                            pointerDisplayId: pointerDid, hidIdleSeconds: Self.hidIdleSeconds(),
                            pixelHash: rawHash, cgImage: nil,
                            error: "FRAME_HELD: failed to apply password redaction mask"
                        )
                    }
                    workingImage = masked
                    redactedCount = rects.count
                }
            }
        }

        let scaled = Self.downscale(workingImage, maxEdge: maxEdge) ?? workingImage
        guard let jpegData = Self.encodeJPEG(scaled, quality: jpegQuality) else {
            return CapturedScreenFrame(
                ok: false, heldReason: nil, redactedCount: redactedCount, jpegBase64: nil,
                imageWidth: scaled.width, imageHeight: scaled.height,
                displayId: target.id, displayIndex: target.index,
                displayCount: displays.count, displayName: target.name,
                displayBounds: target.bounds, displays: displays,
                frontmostApp: frontName, frontmostWindow: nil, frontmostWindowFrame: nil,
                pointerDisplayId: pointerDid, hidIdleSeconds: Self.hidIdleSeconds(),
                pixelHash: rawHash, cgImage: workingImage,
                error: "JPEG encoding failed"
            )
        }

        let (winTitle, winFrame) = Self.frontmostWindowInfo(pid: frontPid)

        return CapturedScreenFrame(
            ok: true,
            heldReason: nil,
            redactedCount: redactedCount,
            jpegBase64: jpegData.base64EncodedString(),
            imageWidth: scaled.width,
            imageHeight: scaled.height,
            displayId: target.id,
            displayIndex: target.index,
            displayCount: displays.count,
            displayName: target.name,
            displayBounds: target.bounds,
            displays: displays,
            frontmostApp: frontName,
            frontmostWindow: winTitle,
            frontmostWindowFrame: winFrame,
            pointerDisplayId: pointerDid,
            hidIdleSeconds: Self.hidIdleSeconds(),
            pixelHash: rawHash,
            cgImage: workingImage,
            error: nil,
            jpegData: jpegData
        )
    }

    /// Capture a high-resolution (2x–4x) fail-closed SecureFieldMask-redacted zoom
    /// crop around a normalized target region (`inspect` tool).
    func captureZoomCrop(
        normalizedX: Double,
        normalizedY: Double,
        widthFraction: Double = 0.28,
        heightFraction: Double = 0.28,
        zoom: Double = 3.0,
        captureDisplay: Any? = nil
    ) -> (ok: Bool, jpegData: Data?, width: Int, height: Int, error: String?) {
        let clampedZoom = max(1.5, min(4.0, zoom))
        let baseFrame = captureRedactedFrame(
            captureDisplay: captureDisplay,
            maxEdge: 2560,
            jpegQuality: 0.85,
            enforceSecureMask: true
        )
        guard baseFrame.ok, let fullImg = baseFrame.cgImage else {
            return (false, nil, 0, 0, baseFrame.error ?? "Zoom capture failed")
        }
        let imgW: Double = Double(fullImg.width)
        let imgH: Double = Double(fullImg.height)
        guard imgW > 16, imgH > 16 else {
            return (false, nil, 0, 0, "Invalid capture geometry")
        }

        // Compute crop box sized inversely to zoom (4x zoom = 25% of frame edge, bounded cleanly).
        let fracW: Double = max(0.08, min(0.65, widthFraction > 0 ? widthFraction : (1.0 / clampedZoom)))
        let fracH: Double = max(0.08, min(0.65, heightFraction > 0 ? heightFraction : (1.0 / clampedZoom)))
        let cropW: Double = max(64.0, min(imgW, imgW * fracW))
        let cropH: Double = max(64.0, min(imgH, imgH * fracH))
        let cx: Double = max(0.0, min(1.0, normalizedX)) * imgW
        let cy: Double = max(0.0, min(1.0, normalizedY)) * imgH
        let maxX: Double = max(0.0, imgW - cropW)
        let maxY: Double = max(0.0, imgH - cropH)
        let rawOx: Double = cx - (cropW / 2.0)
        let rawOy: Double = cy - (cropH / 2.0)
        let ox: Double = max(0.0, min(maxX, rawOx))
        let oy: Double = max(0.0, min(maxY, rawOy))

        guard let cropped = fullImg.cropping(to: CGRect(x: ox, y: oy, width: cropW, height: cropH)) else {
            return (false, nil, 0, 0, "Failed to crop zoom region")
        }
        let output = Self.downscale(cropped, maxEdge: 1280) ?? cropped
        guard let jpeg = Self.encodeJPEG(output, quality: 0.86) else {
            return (false, nil, 0, 0, "Failed to encode zoom JPEG")
        }
        return (true, jpeg, output.width, output.height, nil)
    }

    // MARK: - Helpers

    private static func hidIdleSeconds() -> Double? {
        guard let anyInput = CGEventType(rawValue: UInt32.max) else { return nil }
        let secs = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput)
        return secs.isFinite && secs >= 0 ? secs : nil
    }

    private static func frontmostWindowInfo(pid: pid_t?) -> (String?, CGRect?) {
        guard let pid = pid, pid > 0 else { return (nil, nil) }
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for win in list {
            let ownerPid = (win[kCGWindowOwnerPID as String] as? Int32) ?? 0
            let layer = (win[kCGWindowLayer as String] as? Int) ?? -1
            guard ownerPid == pid && layer == 0 else { continue }
            let title = win[kCGWindowName as String] as? String
            var rect: CGRect? = nil
            if let b = win[kCGWindowBounds as String] as? NSDictionary {
                rect = CGRect(dictionaryRepresentation: b)
            }
            return (title, rect)
        }
        return (nil, nil)
    }

    static func downscale(_ image: CGImage, maxEdge: Int) -> CGImage? {
        let w = image.width
        let h = image.height
        let longest = max(w, h)
        guard longest > maxEdge, maxEdge > 0 else { return image }
        let ratio = Double(maxEdge) / Double(longest)
        let nw = max(2, Int(round(Double(w) * ratio)) & ~1)
        let nh = max(2, Int(round(Double(h) * ratio)) & ~1)
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: nw,
            height: nh,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }
        ctx.interpolationQuality = .medium
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: nw, height: nh))
        return ctx.makeImage()
    }

    static func encodeJPEG(_ image: CGImage, quality: CGFloat) -> Data? {
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            data as CFMutableData,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        let opts: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: max(0.2, min(0.95, quality)),
        ]
        CGImageDestinationAddImage(dest, image, opts as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
    }
}

#if canImport(ScreenCaptureKit)
@available(macOS 13.0, *)
private final class SCStreamDriver: NSObject, SCStreamOutput, SCStreamDelegate {
    let displayId: CGDirectDisplayID
    private let onFrame: (CGImage, CGDirectDisplayID, CGRect) -> Void
    private let outputQueue = DispatchQueue(label: "ai.digby.desktop.screenstream", qos: .userInitiated)
    private let ciContext = CIContext(options: [.cacheIntermediates: false])
    private var stream: SCStream?
    private var displayBounds: CGRect
    private(set) var isRunning = false

    init(displayId: CGDirectDisplayID, onFrame: @escaping (CGImage, CGDirectDisplayID, CGRect) -> Void) {
        self.displayId = displayId
        self.displayBounds = CGDisplayBounds(displayId)
        self.onFrame = onFrame
        super.init()
    }

    func start() {
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [weak self] content, error in
            guard let self = self, error == nil, let content = content else { return }
            guard let scDisplay = content.displays.first(where: { $0.displayID == self.displayId }) ?? content.displays.first else {
                return
            }
            self.displayBounds = CGDisplayBounds(scDisplay.displayID)
            let ownPid = ProcessInfo.processInfo.processIdentifier
            let excludedApps = content.applications.filter { $0.processID == ownPid }
            let filter = SCContentFilter(display: scDisplay, excludingApplications: excludedApps, exceptingWindows: [])

            let cfg = SCStreamConfiguration()
            let scale = min(1.0, Double(ScreenStreamManager.defaultMaxEdge) / Double(max(1, max(scDisplay.width, scDisplay.height))))
            cfg.width = max(2, Int(round(Double(scDisplay.width) * scale)) & ~1)
            cfg.height = max(2, Int(round(Double(scDisplay.height) * scale)) & ~1)
            cfg.minimumFrameInterval = CMTime(value: 1, timescale: 5) // 5 fps bounded
            cfg.queueDepth = 3
            cfg.pixelFormat = kCVPixelFormatType_32BGRA
            cfg.showsCursor = true
            cfg.capturesAudio = false

            let stream = SCStream(filter: filter, configuration: cfg, delegate: self)
            do {
                try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.outputQueue)
                stream.startCapture { [weak self] startErr in
                    if startErr == nil {
                        self?.isRunning = true
                    }
                }
                self.stream = stream
            } catch {
                self.isRunning = false
            }
        }
    }

    func stop() {
        isRunning = false
        let s = stream
        stream = nil
        s?.stopCapture(completionHandler: nil)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let statusRaw = attachments.first?[SCStreamFrameInfo.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw),
              status == .complete else {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let ci = CIImage(cvPixelBuffer: pixelBuffer)
        guard let cg = ciContext.createCGImage(ci, from: ci.extent) else { return }
        onFrame(cg, displayId, displayBounds)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        isRunning = false
    }
}
#endif
