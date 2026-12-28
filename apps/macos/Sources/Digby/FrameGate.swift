import CoreGraphics
import Foundation

// ── High-Speed Frame Diffing, Pixel Hashing & TOCTOU Patch Verification ──────
// Combines the three highest-leverage native visual primitives:
//   1. Dense 256×160 luma sample grid (~1 sample per 5px on 1280w, threshold 6)
//      emitting normalized changedRect [x, y, w, h] so small typing edits never
//      get missed while identical frames are skipped at near-zero CPU cost.
//   2. Exact pixel-buffer Hasher for strict unchanged-screen detection (e.g.
//      6×9px calculator digit changes that 8×8 perceptual hashes miss).
//   3. 16×10 RGBA TOCTOU patch comparison around a click/drag target immediately
//      before mouseDown (catches popups, scrolling, and focus shifts during LLM
//      inference) AND post-click local mutation verification.

final class FrameGate {
    struct GridSummary: Equatable {
        let changed: Bool
        /// Normalized [x, y, w, h] in 0...1 top-left coordinates; nil when unchanged.
        let changedRect: CGRect?
        let changedCells: Int
        let totalCells: Int
    }

    struct Patch: Equatable {
        static let width = 16
        static let height = 10
        /// RGBA8 bytes: width * height * 4 = 640 bytes
        let rgba: [UInt8]
        let centerNormalized: CGPoint
    }

    static let gridWidth = 256
    static let gridHeight = 160
    static let lumaThreshold: Int = 6

    private var baselineLuma: [UInt8]? = nil

    func reset() {
        baselineLuma = nil
    }

    /// Compare `image` against the retained baseline using a 256×160 luma grid.
    /// Holds the previous baseline until a real change crosses `lumaThreshold`
    /// so slow gradual transitions accumulate rather than getting lost.
    func evaluate(_ image: CGImage) -> GridSummary {
        guard let current = Self.sampleLumaGrid(image, width: Self.gridWidth, height: Self.gridHeight) else {
            return GridSummary(changed: true, changedRect: CGRect(x: 0, y: 0, width: 1, height: 1), changedCells: 0, totalCells: Self.gridWidth * Self.gridHeight)
        }

        guard let prev = baselineLuma, prev.count == current.count else {
            baselineLuma = current
            return GridSummary(
                changed: true,
                changedRect: CGRect(x: 0, y: 0, width: 1, height: 1),
                changedCells: current.count,
                totalCells: current.count
            )
        }

        let summary = Self.diffLumaGrids(
            previous: prev,
            current: current,
            width: Self.gridWidth,
            height: Self.gridHeight,
            threshold: Self.lumaThreshold
        )
        if summary.changed {
            baselineLuma = current
        }
        return summary
    }

    /// Pure luma-grid diffing (unit-tested).
    static func diffLumaGrids(
        previous: [UInt8],
        current: [UInt8],
        width: Int,
        height: Int,
        threshold: Int = lumaThreshold
    ) -> GridSummary {
        let total = width * height
        guard previous.count == total, current.count == total, width > 0, height > 0 else {
            return GridSummary(changed: true, changedRect: CGRect(x: 0, y: 0, width: 1, height: 1), changedCells: total, totalCells: max(1, total))
        }

        var minX = width
        var minY = height
        var maxX = -1
        var maxY = -1
        var changedCount = 0

        for y in 0..<height {
            let row = y * width
            for x in 0..<width {
                let idx = row + x
                let delta = abs(Int(current[idx]) - Int(previous[idx]))
                if delta > threshold {
                    changedCount += 1
                    if x < minX { minX = x }
                    if x > maxX { maxX = x }
                    if y < minY { minY = y }
                    if y > maxY { maxY = y }
                }
            }
        }

        guard changedCount > 0, maxX >= minX, maxY >= minY else {
            return GridSummary(changed: false, changedRect: nil, changedCells: 0, totalCells: total)
        }

        let rect = CGRect(
            x: Double(minX) / Double(width),
            y: Double(minY) / Double(height),
            width: Double(maxX - minX + 1) / Double(width),
            height: Double(maxY - minY + 1) / Double(height)
        )
        return GridSummary(changed: true, changedRect: rect, changedCells: changedCount, totalCells: total)
    }

    /// Exact pixel-data content hash (catches tiny 6×9px text/digit mutations).
    static func exactPixelHash(_ image: CGImage) -> UInt64 {
        var hasher = Hasher()
        hasher.combine(image.width)
        hasher.combine(image.height)
        if let cfData = image.dataProvider?.data {
            let len = CFDataGetLength(cfData)
            if let ptr = CFDataGetBytePtr(cfData), len > 0 {
                hasher.combine(bytes: UnsafeRawBufferPointer(start: ptr, count: len))
            }
        }
        return UInt64(bitPattern: Int64(hasher.finalize()))
    }

    // MARK: - 16×10 TOCTOU Target Patch Check

    /// Crop a 64×36 pixel patch around `normalizedPoint` (top-left 0...1) in `image`
    /// and downsample to 16×10 RGBA8 for sub-millisecond TOCTOU stability checks.
    static func capturePatch(
        in image: CGImage,
        normalizedPoint: CGPoint,
        cropWidthPx: Int = 64,
        cropHeightPx: Int = 36
    ) -> Patch? {
        let imgW = image.width
        let imgH = image.height
        guard imgW > 0, imgH > 0 else { return nil }

        let cx = max(0, min(imgW - 1, Int(round(normalizedPoint.x * Double(imgW)))))
        let cy = max(0, min(imgH - 1, Int(round(normalizedPoint.y * Double(imgH)))))
        let cw = min(cropWidthPx, imgW)
        let ch = min(cropHeightPx, imgH)
        let x0 = max(0, min(imgW - cw, cx - cw / 2))
        let y0 = max(0, min(imgH - ch, cy - ch / 2))

        // CGImage.cropping uses top-left pixel origin directly.
        guard let cropped = image.cropping(to: CGRect(x: x0, y: y0, width: cw, height: ch)) else {
            return nil
        }

        let pw = Patch.width
        let ph = Patch.height
        let bytesPerRow = pw * 4
        var rgba = [UInt8](repeating: 0, count: bytesPerRow * ph)
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &rgba,
            width: pw,
            height: ph,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }
        ctx.interpolationQuality = .low
        ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: pw, height: ph))
        return Patch(rgba: rgba, centerNormalized: normalizedPoint)
    }

    /// Mean per-channel RGB delta between two 16×10 patches.
    static func patchMeanRGBDelta(_ a: Patch, _ b: Patch) -> Double {
        let count = min(a.rgba.count, b.rgba.count)
        guard count >= 4 else { return 255.0 }
        let pixels = count / 4
        var sum = 0
        for p in 0..<pixels {
            let i = p * 4
            sum += abs(Int(a.rgba[i]) - Int(b.rgba[i]))
            sum += abs(Int(a.rgba[i + 1]) - Int(b.rgba[i + 1]))
            sum += abs(Int(a.rgba[i + 2]) - Int(b.rgba[i + 2]))
        }
        return Double(sum) / Double(pixels * 3)
    }

    /// True if the target region is still visually unchanged (< 12 mean per-channel RGB delta).
    static func patchUnchanged(_ before: Patch, _ after: Patch, maxMeanDelta: Double = 12.0) -> Bool {
        return patchMeanRGBDelta(before, after) < maxMeanDelta
    }

    // MARK: - Internal Luma Downsampler

    static func sampleLumaGrid(_ image: CGImage, width: Int, height: Int) -> [UInt8]? {
        guard width > 0, height > 0 else { return nil }
        var luma = [UInt8](repeating: 0, count: width * height)
        let cs = CGColorSpaceCreateDeviceGray()
        guard let ctx = CGContext(
            data: &luma,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else {
            return nil
        }
        ctx.interpolationQuality = .low
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return luma
    }
}
