// SUP-8 — Shortcuts / Siri actions (iOS 17+), compiled into the MAIN APP
// target by plugins/with-digby-app-intents.js at `expo prebuild`.
//
//   Ask Digby                 text → a new chat
//   Hand off to [agent]       give one of your agents a task
//   Open [agent]              open an agent
//   Show my approvals         open the Inbox
//
// THE SESSION STAYS IN THE APP. These intents never read the refresh token and
// it is not shared through a keychain access group. Each one writes a one-shot
// request into the App Group (DigbyShared.pendingIntentSlot) and opens
// digby://intent/<id>; the app checks the id and freshness, removes the
// request and completes it with its normal authenticated client
// (apps/mobile/app/intent/[id].tsx, lib/pending-intent.ts). A digby://intent
// link from anywhere else finds no matching request and does nothing.
//
// NOTHING HERE APPROVES ANYTHING. There is no approve intent; "Show my
// approvals" only opens the Inbox, where approving needs device authentication.

import AppIntents
import Foundation
import UIKit

@available(iOS 17.0, *)
enum DigbyIntentHandoff {
  @MainActor
  static func open(kind: String, agentId: String? = nil, text: String? = nil) async throws {
    let id = UUID().uuidString
    var payload: [String: Any] = ["id": id, "kind": kind, "createdAt": Date().timeIntervalSince1970]
    if let agentId { payload["agentId"] = agentId }
    if let text { payload["text"] = String(text.prefix(8000)) }
    let data = try JSONSerialization.data(withJSONObject: payload)
    DigbyShared.defaults?.set(String(data: data, encoding: .utf8), forKey: DigbyShared.pendingIntentSlot)
    if let url = URL(string: "digby://intent/\(id)") {
      await UIApplication.shared.open(url)
    }
  }
}

@available(iOS 17.0, *)
struct AskDigbyIntent: AppIntent {
  static var title: LocalizedStringResource { "Ask Digby" }
  static var description: IntentDescription { IntentDescription("Start a new Digby chat with your question. Digby opens to send it.") }
  static var openAppWhenRun: Bool { true }

  @Parameter(title: "Question", inputOptions: String.IntentInputOptions(multiline: true))
  var question: String

  static var parameterSummary: some ParameterSummary { Summary("Ask Digby \(\.$question)") }

  init() {}

  @MainActor
  func perform() async throws -> some IntentResult {
    try await DigbyIntentHandoff.open(kind: "ask", text: question)
    return .result()
  }
}

@available(iOS 17.0, *)
struct HandOffToAgentIntent: AppIntent {
  static var title: LocalizedStringResource { "Hand off to agent" }
  static var description: IntentDescription { IntentDescription("Give one of your Digby agents a task. Anything it needs to approve still waits in your inbox.") }
  static var openAppWhenRun: Bool { true }

  @Parameter(title: "Agent")
  var agent: AgentEntity

  @Parameter(title: "Task", inputOptions: String.IntentInputOptions(multiline: true))
  var task: String

  static var parameterSummary: some ParameterSummary { Summary("Hand off \(\.$task) to \(\.$agent)") }

  init() {}

  @MainActor
  func perform() async throws -> some IntentResult {
    try await DigbyIntentHandoff.open(kind: "handoff", agentId: agent.id, text: task)
    return .result()
  }
}

@available(iOS 17.0, *)
struct OpenAgentIntent: AppIntent {
  static var title: LocalizedStringResource { "Open agent" }
  static var description: IntentDescription { IntentDescription("Open one of your Digby agents.") }
  static var openAppWhenRun: Bool { true }

  @Parameter(title: "Agent")
  var agent: AgentEntity

  static var parameterSummary: some ParameterSummary { Summary("Open \(\.$agent)") }

  init() {}

  @MainActor
  func perform() async throws -> some IntentResult {
    try await DigbyIntentHandoff.open(kind: "open_agent", agentId: agent.id)
    return .result()
  }
}

@available(iOS 17.0, *)
struct ShowApprovalsIntent: AppIntent {
  static var title: LocalizedStringResource { "Show my approvals" }
  static var description: IntentDescription { IntentDescription("Open your Digby inbox of approvals and questions. Approving happens in the app.") }
  static var openAppWhenRun: Bool { true }

  init() {}

  @MainActor
  func perform() async throws -> some IntentResult {
    try await DigbyIntentHandoff.open(kind: "approvals")
    return .result()
  }
}

@available(iOS 17.0, *)
struct DigbyShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: AskDigbyIntent(),
      phrases: ["Ask \(.applicationName)", "Ask \(.applicationName) a question"],
      shortTitle: "Ask Digby",
      systemImageName: "bubble.left.and.text.bubble.right"
    )
    AppShortcut(
      intent: HandOffToAgentIntent(),
      phrases: ["Hand off to an agent in \(.applicationName)", "Give a \(.applicationName) agent a task"],
      shortTitle: "Hand off",
      systemImageName: "arrow.right.circle"
    )
    AppShortcut(
      intent: OpenAgentIntent(),
      phrases: ["Open an agent in \(.applicationName)", "Open a \(.applicationName) agent"],
      shortTitle: "Open agent",
      systemImageName: "person.crop.circle"
    )
    AppShortcut(
      intent: ShowApprovalsIntent(),
      phrases: ["Show my approvals in \(.applicationName)", "Show my \(.applicationName) approvals"],
      shortTitle: "Approvals",
      systemImageName: "checkmark.shield"
    )
  }
}
