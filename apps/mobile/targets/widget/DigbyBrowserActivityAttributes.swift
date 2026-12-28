import ActivityKit
import Foundation

/// Shared ActivityKit attributes for Digby's live browser agent sessions.
/// Kept byte-identical with `targets/widget/DigbyBrowserActivityAttributes.swift`
/// (pinned by unit tests) so the main app's DigbyNative pod and the DigbyWidget
/// extension always match ActivityKit's structural Codable contract.
@available(iOS 16.2, *)
public struct DigbyBrowserActivityAttributes: ActivityAttributes, Sendable {
  public struct ContentState: Codable, Hashable, Sendable {
    public var domain: String
    public var status: String
    public var step: Int
    public var needsTakeover: Bool
    public var reason: String?

    public init(
      domain: String,
      status: String,
      step: Int,
      needsTakeover: Bool,
      reason: String? = nil
    ) {
      self.domain = domain
      self.status = status
      self.step = step
      self.needsTakeover = needsTakeover
      self.reason = reason
    }
  }

  public var runId: String
  public var chatId: String

  public init(runId: String, chatId: String) {
    self.runId = runId
    self.chatId = chatId
  }
}
