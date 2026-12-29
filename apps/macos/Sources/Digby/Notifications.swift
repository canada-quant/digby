import Foundation
import UserNotifications

// ── Native macOS Notification Center Bridge ──────────────────────────────────
// Delivers non-intrusive macOS notifications for:
//   - Background desktop task completion
//   - Pending visual approval requests when Digby's main window is hidden
//   - Instant human takeover / Double-Esc stops
//
// Safely guarded so unsigned CLI unit-test executables (without a `.app`
// bundle identifier) never throw UNUserNotificationCenter bundle exceptions.

final class DigbyNotifications {
    static let shared = DigbyNotifications()

    enum Category: String {
        case taskCompleted = "digby.task.completed"
        case approvalNeeded = "digby.approval.needed"
        case takeoverStopped = "digby.takeover.stopped"
    }

    private init() {}

    static var isBundleSupported: Bool {
        guard let bid = Bundle.main.bundleIdentifier, !bid.isEmpty else { return false }
        return Bundle.main.bundleURL.pathExtension == "app"
    }

    func requestAuthorizationIfNeeded() {
        guard Self.isBundleSupported else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    func post(title: String, body: String, category: Category) {
        guard Self.isBundleSupported else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.categoryIdentifier = category.rawValue
        if category == .approvalNeeded {
            content.sound = .default
        }
        let req = UNNotificationRequest(
            identifier: "digby-\(category.rawValue)-\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }
}
