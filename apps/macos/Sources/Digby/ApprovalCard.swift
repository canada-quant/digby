import Carbon
import Cocoa
import CoreGraphics
import SwiftUI

// ── Isolated Visual Action Approval Card (Anti-Self-Approval + Cropped Preview) ─
// Displays a non-focusable, capture-excluded (`sharingType = .none`) confirmation
// card showing a redacted 320×180 cropped screenshot around the proposed target
// with a high-contrast crosshair, resolved AX/OCR label, action summary, and
// Allow once (⌘⇧↵) / Deny (Esc) controls.
//
// Security invariant:
//   - Anti-self-approval: custom `AntiSpoofApprovalPanel.sendEvent` drops ANY
//     event carrying `DesktopSafety.eventTag` so Digby's own synthetic cursor or
//     keyboard can NEVER click its own "Allow once" button!
//   - 24-second fail-closed auto-cancel timeout.

private final class AntiSpoofApprovalPanel: NSPanel {
    override func sendEvent(_ event: NSEvent) {
        if let cg = event.cgEvent, DesktopSafety.isDigbySyntheticEvent(cg) {
            return
        }
        super.sendEvent(event)
    }
}

struct ApprovalRequest {
    let id: String
    let title: String
    let detail: String
    let targetLabel: String?
    /// Optional 320×180 redacted crop centered around the target point
    let previewImage: NSImage?
    let timeoutSeconds: TimeInterval

    init(
        id: String = UUID().uuidString,
        title: String,
        detail: String,
        targetLabel: String? = nil,
        previewImage: NSImage? = nil,
        timeoutSeconds: TimeInterval = 24.0
    ) {
        self.id = id
        self.title = title
        self.detail = detail
        self.targetLabel = targetLabel
        self.previewImage = previewImage
        self.timeoutSeconds = timeoutSeconds
    }
}

final class ApprovalCardController {
    static let shared = ApprovalCardController()

    private var panel: AntiSpoofApprovalPanel?
    private var timeoutWork: DispatchWorkItem?
    private var keyMonitor: Any?
    private var pendingDecision: ((Bool) -> Void)?

    private init() {}

    /// Crop a 320×180 preview image around `normalizedPoint` (top-left 0...1) from
    /// an already-redacted CGImage and draw a high-contrast target crosshair onto it.
    static func makeTargetCropPreview(
        from redactedImage: CGImage,
        normalizedPoint: CGPoint,
        cropSize: CGSize = CGSize(width: 320, height: 180)
    ) -> NSImage? {
        let imgW = redactedImage.width
        let imgH = redactedImage.height
        guard imgW > 0, imgH > 0 else { return nil }

        let cw = min(imgW, Int(cropSize.width))
        let ch = min(imgH, Int(cropSize.height))
        let cx = max(0, min(imgW - 1, Int(round(normalizedPoint.x * Double(imgW)))))
        let cy = max(0, min(imgH - 1, Int(round(normalizedPoint.y * Double(imgH)))))
        let x0 = max(0, min(imgW - cw, cx - cw / 2))
        let y0 = max(0, min(imgH - ch, cy - ch / 2))

        guard let cropped = redactedImage.cropping(to: CGRect(x: x0, y: y0, width: cw, height: ch)) else {
            return nil
        }

        let relX = CGFloat(cx - x0)
        let relYTop = CGFloat(cy - y0)
        let relYBottom = CGFloat(ch) - relYTop

        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: cw,
            height: ch,
            bitsPerComponent: 8,
            bytesPerRow: cw * 4,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return NSImage(cgImage: cropped, size: NSSize(width: cw, height: ch))
        }

        ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: cw, height: ch))

        // High-contrast dark halo + amber target ring + crosshair
        ctx.setStrokeColor(CGColor(red: 0, green: 0, blue: 0, alpha: 0.75))
        ctx.setLineWidth(4.5)
        ctx.strokeEllipse(in: CGRect(x: relX - 13, y: relYBottom - 13, width: 26, height: 26))

        ctx.setStrokeColor(CGColor(red: 1.0, green: 0.76, blue: 0.14, alpha: 0.98))
        ctx.setLineWidth(2.2)
        ctx.strokeEllipse(in: CGRect(x: relX - 13, y: relYBottom - 13, width: 26, height: 26))
        ctx.move(to: CGPoint(x: relX - 20, y: relYBottom))
        ctx.addLine(to: CGPoint(x: relX - 6, y: relYBottom))
        ctx.move(to: CGPoint(x: relX + 6, y: relYBottom))
        ctx.addLine(to: CGPoint(x: relX + 20, y: relYBottom))
        ctx.move(to: CGPoint(x: relX, y: relYBottom - 20))
        ctx.addLine(to: CGPoint(x: relX, y: relYBottom - 6))
        ctx.move(to: CGPoint(x: relX, y: relYBottom + 6))
        ctx.addLine(to: CGPoint(x: relX, y: relYBottom + 20))
        ctx.strokePath()

        let finalImg = ctx.makeImage() ?? cropped
        return NSImage(cgImage: finalImg, size: NSSize(width: cw, height: ch))
    }

    func prompt(_ request: ApprovalRequest, completion: @escaping (Bool) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                completion(false)
                return
            }
            self.resolve(approved: false)
            self.pendingDecision = completion

            let p = AntiSpoofApprovalPanel(
                contentRect: NSRect(x: 0, y: 0, width: 380, height: request.previewImage != nil ? 310 : 148),
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            p.isOpaque = false
            p.backgroundColor = .clear
            p.hasShadow = true
            p.level = .screenSaver
            p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            p.sharingType = .none // Never captured in screenshots!
            p.hidesOnDeactivate = false

            let view = ApprovalCardView(
                request: request,
                onApprove: { [weak self] in self?.resolve(approved: true) },
                onDeny: { [weak self] in self?.resolve(approved: false) }
            )
            let host = NSHostingView(rootView: view)
            p.contentView = host
            let size = host.fittingSize
            p.setContentSize(NSSize(width: max(380, size.width), height: max(144, size.height)))

            if let screen = NSScreen.main ?? NSScreen.screens.first {
                let x = screen.visibleFrame.midX - p.frame.width / 2
                let y = screen.visibleFrame.maxY - p.frame.height - 96
                p.setFrameOrigin(NSPoint(x: x, y: y))
            }

            self.panel = p
            p.orderFrontRegardless()

            // Global shortcut ⌘⇧↵ approves, Esc denies (ignores synthetic Digby events!)
            self.keyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] ev in
                if let cg = ev.cgEvent, DesktopSafety.isDigbySyntheticEvent(cg) { return }
                let mods = ev.modifierFlags.intersection(.deviceIndependentFlagsMask)
                if ev.keyCode == 53 {
                    self?.resolve(approved: false)
                } else if ev.keyCode == 36 && mods.contains(.command) && mods.contains(.shift) {
                    self?.resolve(approved: true)
                }
            }

            let work = DispatchWorkItem { [weak self] in
                self?.resolve(approved: false)
            }
            self.timeoutWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + max(5.0, request.timeoutSeconds), execute: work)
        }
    }

    func dismiss() {
        DispatchQueue.main.async { [weak self] in
            self?.resolve(approved: false)
        }
    }

    private func resolve(approved: Bool) {
        timeoutWork?.cancel()
        timeoutWork = nil
        if let mon = keyMonitor {
            NSEvent.removeMonitor(mon)
            keyMonitor = nil
        }
        panel?.orderOut(nil)
        panel = nil
        if let cb = pendingDecision {
            pendingDecision = nil
            cb(approved)
        }
    }
}

private struct ApprovalCardView: View {
    let request: ApprovalRequest
    let onApprove: () -> Void
    let onDeny: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "shield.lefthalf.filled")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(Color(NSColor.systemOrange))
                Text(request.title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(.primary)
                Spacer()
                Text("Digby Review")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundColor(.secondary)
            }

            if let img = request.previewImage {
                Image(nsImage: img)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: 348, maxHeight: 170)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(Color.primary.opacity(0.14), lineWidth: 1)
                    )
            }

            if let label = request.targetLabel, !label.isEmpty {
                Text("Target: \(label)")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundColor(.primary)
                    .lineLimit(1)
            }

            Text(request.detail)
                .font(.system(size: 12))
                .foregroundColor(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                Spacer()
                Button("Deny (Esc)") { onDeny() }
                    .controlSize(.small)
                Button("Allow once (⌘⇧↵)") { onApprove() }
                    .controlSize(.small)
            }
        }
        .padding(14)
        .frame(width: 380)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(Color(NSColor.windowBackgroundColor).opacity(0.97))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color(NSColor.systemOrange).opacity(0.45), lineWidth: 1)
        )
    }
}
