// SUP-8 — shared by the main app (App Intents) and the widget extension
// (@bacons/apple-targets links every file in targets/widget/_shared into both).
//
// The App Group store holds ONLY what the app writes through
// lib/widget-snapshot.ts (agent id, emoji, name, status, counts, last activity)
// and the one-shot Shortcuts hand-over (lib/pending-intent.ts). The session's
// refresh token never leaves the app's own Keychain item.

import AppIntents
import Foundation

enum DigbyShared {
  static let appGroup = "group.ai.digby.mobile"
  static let snapshotKey = "digby.widget.v1"
  static let pendingIntentSlot = "digby.pendingIntent.v1"
  static let widgetKind = "DigbyAgentWidget"

  static var defaults: UserDefaults? { UserDefaults(suiteName: appGroup) }
}

struct DigbyWidgetLabels: Codable, Hashable, Sendable {
  var active: String
  var paused: String
  var stopped: String
  var findings: String
  var approvals: String
  var lastActivity: String
  var never: String
  var pickAgent: String
  var signedOut: String
  var noAgents: String

  static let fallback = DigbyWidgetLabels(
    active: "Active", paused: "Paused", stopped: "Stopped", findings: "Findings", approvals: "Approvals",
    lastActivity: "Last activity", never: "No activity yet", pickAgent: "Choose an agent",
    signedOut: "Open Digby to sign in", noAgents: "No agents yet"
  )
}

struct DigbyWidgetAgent: Codable, Hashable, Sendable {
  var id: String
  var name: String
  var emoji: String
  var status: String
  var running: Bool
  var findings: Int
  var approvals: Int
  var lastActivityAt: String?

  var lastActivityDate: Date? {
    guard let s = lastActivityAt else { return nil }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.date(from: s) ?? ISO8601DateFormatter().date(from: s)
  }

  static let sample = DigbyWidgetAgent(id: "sample", name: "Inbox triage", emoji: "📬", status: "active", running: false, findings: 3, approvals: 1, lastActivityAt: nil)
}

struct DigbyWidgetSnapshot: Codable, Sendable {
  var v: Int
  var signedIn: Bool
  var updatedAt: String
  var locale: String
  var agents: [DigbyWidgetAgent]
  var labels: DigbyWidgetLabels

  /// The snapshot the app last wrote (ExtensionStorage stores it as a JSON string), or nil.
  static func load() -> DigbyWidgetSnapshot? {
    guard let defaults = DigbyShared.defaults else { return nil }
    let data: Data?
    if let s = defaults.string(forKey: DigbyShared.snapshotKey) {
      data = s.data(using: .utf8)
    } else {
      data = defaults.data(forKey: DigbyShared.snapshotKey)
    }
    guard let data, let snap = try? JSONDecoder().decode(DigbyWidgetSnapshot.self, from: data), snap.v == 1 else { return nil }
    return snap
  }
}

// MARK: - The agent entity (widget configuration + Shortcuts parameters)

@available(iOS 17.0, *)
struct AgentEntity: AppEntity {
  static var typeDisplayRepresentation: TypeDisplayRepresentation { TypeDisplayRepresentation(name: "Agent") }
  static let defaultQuery = AgentQuery()

  var id: String
  var name: String
  var emoji: String

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(emoji.isEmpty ? "" : emoji + " ")\(name)")
  }
}

@available(iOS 17.0, *)
struct AgentQuery: EntityQuery {
  func entities(for identifiers: [AgentEntity.ID]) async throws -> [AgentEntity] {
    all().filter { identifiers.contains($0.id) }
  }

  func suggestedEntities() async throws -> [AgentEntity] { all() }

  func defaultResult() async -> AgentEntity? { all().first }

  private func all() -> [AgentEntity] {
    guard let snap = DigbyWidgetSnapshot.load(), snap.signedIn else { return [] }
    return snap.agents.map { AgentEntity(id: $0.id, name: $0.name, emoji: $0.emoji) }
  }
}

/// The widget's "Edit Widget" choice: which agent it shows.
@available(iOS 17.0, *)
struct SelectAgentIntent: WidgetConfigurationIntent {
  static var title: LocalizedStringResource { "Choose an agent" }
  static var description: IntentDescription { IntentDescription("Pick the agent this widget shows.") }

  @Parameter(title: "Agent")
  var agent: AgentEntity?

  init() {}

  init(agent: AgentEntity?) {
    self.agent = agent
  }
}
