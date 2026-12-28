import CoreGraphics
import Foundation

// ── Pure Geometry & Collision-Avoidance Layout Solver for Screen Annotations ─
// Shared by AnnotationOverlay and DigbyPhase2Tests (zero AppKit state):
//   1. `placeCallout`: places a callout bubble around a target rect while
//      minimizing overlap against reserved rects (floating HUD pill, existing
//      rings/callouts) and clamping strictly within `visibleBounds`.
//   2. `leaderEdge`: clips a connector line from callout edge to target ring.
//   3. `filterNumberBadges`: collision-filters Set-of-Mark AX number badges
//      (36×32pt min spacing, capped at 48) for voice "click number N".
//   4. `pointHitsStrokeBand`: smart click-through hit-testing so box interiors
//      pass clicks through to underlying apps while borders/close-X stay active.

enum AnnotationLayout {
    struct NumberBadgeCandidate: Equatable {
        let id: Int
        let label: String
        let center: CGPoint
        let frame: CGRect
    }

    static func overlapArea(_ a: CGRect, _ b: CGRect) -> CGFloat {
        let inter = a.intersection(b)
        guard !inter.isNull, !inter.isEmpty else { return 0 }
        return inter.width * inter.height
    }

    /// Choose a non-overlapping placement for a callout bubble around `anchor`
    /// inside `visibleBounds`, avoiding `reserved` rects (pill + other marks).
    static func placeCallout(
        around anchor: CGRect,
        size: CGSize,
        reserved: [CGRect],
        within visibleBounds: CGRect,
        gap: CGFloat = 12.0,
        margin: CGFloat = 10.0
    ) -> CGRect {
        let safeBounds = visibleBounds.insetBy(dx: margin, dy: margin)
        guard safeBounds.width >= size.width, safeBounds.height >= size.height else {
            return CGRect(origin: visibleBounds.origin, size: size)
        }

        func clamp(_ r: CGRect) -> CGRect {
            let x = max(safeBounds.minX, min(safeBounds.maxX - r.width, r.origin.x))
            let y = max(safeBounds.minY, min(safeBounds.maxY - r.height, r.origin.y))
            return CGRect(x: x, y: y, width: r.width, height: r.height)
        }

        let offsets: [CGFloat] = [0, 36, -36, 72, -72]
        var candidates: [CGRect] = []

        // Prefer right, above, left, below (in Quartz or AppKit coordinates symmetrically)
        for off in offsets {
            candidates.append(clamp(CGRect(x: anchor.maxX + gap, y: anchor.midY - size.height / 2 + off, width: size.width, height: size.height)))
            candidates.append(clamp(CGRect(x: anchor.midX - size.width / 2 + off, y: anchor.maxY + gap, width: size.width, height: size.height)))
            candidates.append(clamp(CGRect(x: anchor.minX - gap - size.width, y: anchor.midY - size.height / 2 + off, width: size.width, height: size.height)))
            candidates.append(clamp(CGRect(x: anchor.midX - size.width / 2 + off, y: anchor.minY - gap - size.height, width: size.width, height: size.height)))
        }

        var best = candidates.first ?? clamp(CGRect(origin: anchor.origin, size: size))
        var bestScore = CGFloat.greatestFiniteMagnitude

        for cand in candidates {
            var score = overlapArea(cand, anchor) * 4.0
            for res in reserved {
                score += overlapArea(cand, res) * 2.0
            }
            // Mild tie-breaker favoring closeness to anchor
            let dist = hypot(cand.midX - anchor.midX, cand.midY - anchor.midY)
            score += dist * 0.01
            if score < bestScore {
                bestScore = score
                best = cand
                if score < 1.0 { break }
            }
        }
        return best
    }

    /// Compute boundary-clipped endpoints connecting `fromRect` to `toRect`.
    static func leaderEdge(from fromRect: CGRect, to toRect: CGRect) -> (start: CGPoint, end: CGPoint) {
        let p1 = CGPoint(x: fromRect.midX, y: fromRect.midY)
        let p2 = CGPoint(x: toRect.midX, y: toRect.midY)
        return (clipRayExit(from: p1, toward: p2, rect: fromRect), clipRayExit(from: p2, toward: p1, rect: toRect))
    }

    private static func clipRayExit(from center: CGPoint, toward target: CGPoint, rect: CGRect) -> CGPoint {
        let dx = target.x - center.x
        let dy = target.y - center.y
        guard abs(dx) > 0.001 || abs(dy) > 0.001 else { return center }
        let hw = max(1.0, rect.width / 2.0)
        let hh = max(1.0, rect.height / 2.0)
        let tx = abs(dx) > 0.001 ? hw / abs(dx) : CGFloat.greatestFiniteMagnitude
        let ty = abs(dy) > 0.001 ? hh / abs(dy) : CGFloat.greatestFiniteMagnitude
        let t = min(1.0, min(tx, ty))
        return CGPoint(x: center.x + dx * t, y: center.y + dy * t)
    }

    /// Collision-filter numbered Set-of-Mark AX badges (min spacing 36×32pt, max 48).
    static func filterNumberBadges(
        _ candidates: [NumberBadgeCandidate],
        minSpacingX: CGFloat = 36.0,
        minSpacingY: CGFloat = 32.0,
        maxCount: Int = 48
    ) -> [NumberBadgeCandidate] {
        var accepted: [NumberBadgeCandidate] = []
        for cand in candidates {
            if accepted.count >= maxCount { break }
            let collides = accepted.contains { other in
                abs(other.center.x - cand.center.x) < minSpacingX
                    && abs(other.center.y - cand.center.y) < minSpacingY
            }
            if !collides {
                accepted.append(cand)
            }
        }
        return accepted
    }

    /// True ONLY when `point` falls within a `strokeWidth`-wide band around `rect`'s perimeter
    /// (leaving the interior completely click-through to the underlying application).
    static func pointHitsStrokeBand(_ point: CGPoint, rect: CGRect, strokeWidth: CGFloat = 12.0) -> Bool {
        let half = max(2.0, strokeWidth / 2.0)
        let outer = rect.insetBy(dx: -half, dy: -half)
        guard outer.contains(point) else { return false }
        let inner = rect.insetBy(dx: half, dy: half)
        if inner.width <= 0 || inner.height <= 0 { return true }
        return !inner.contains(point)
    }
}
