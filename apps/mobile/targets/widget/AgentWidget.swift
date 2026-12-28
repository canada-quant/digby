// SUP-8 — the iOS home-screen widget: one agent per widget.
//
// Shows the agent's emoji and name, active / paused, open findings, what waits
// on you (approvals + questions) and the last activity — read from the
// counts-only snapshot the app writes to the App Group (DigbyShared.swift).
// It never calls the network and never sees a token. Tapping opens
// digby://agent/<id>. The labels arrive pre-translated in the snapshot, so
// the widget follows the app's language (en-CA / fr-CA).

import SwiftUI
import WidgetKit

struct AgentEntry: TimelineEntry {
  let date: Date
  let snapshot: DigbyWidgetSnapshot?
  let agent: DigbyWidgetAgent?
}

struct AgentProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> AgentEntry {
    AgentEntry(date: .now, snapshot: nil, agent: .sample)
  }

  func snapshot(for configuration: SelectAgentIntent, in context: Context) async -> AgentEntry {
    context.isPreview && DigbyWidgetSnapshot.load() == nil ? placeholder(in: context) : entry(for: configuration)
  }

  func timeline(for configuration: SelectAgentIntent, in context: Context) async -> Timeline<AgentEntry> {
    // The app reloads the timeline whenever it writes a new snapshot; this
    // half-hourly re-read only keeps "last activity" ageing.
    Timeline(entries: [entry(for: configuration)], policy: .after(Date().addingTimeInterval(30 * 60)))
  }

  private func entry(for configuration: SelectAgentIntent) -> AgentEntry {
    let snap = DigbyWidgetSnapshot.load()
    let agents = snap?.signedIn == true ? snap?.agents ?? [] : []
    let agent = agents.first(where: { $0.id == configuration.agent?.id }) ?? (agents.count == 1 ? agents.first : nil)
    return AgentEntry(date: .now, snapshot: snap, agent: agent)
  }
}

struct AgentWidgetView: View {
  let entry: AgentEntry
  @Environment(\.widgetFamily) private var family

  private var labels: DigbyWidgetLabels { entry.snapshot?.labels ?? .fallback }
  private var locale: Locale { Locale(identifier: entry.snapshot?.locale ?? "en-CA") }

  var body: some View {
    Group {
      if let snap = entry.snapshot, !snap.signedIn {
        message(labels.signedOut)
      } else if let agent = entry.agent {
        card(agent)
          .widgetURL(URL(string: "digby://agent/\(agent.id)"))
      } else {
        message(entry.snapshot?.agents.isEmpty == false ? labels.pickAgent : labels.noAgents)
          .widgetURL(URL(string: "digby://agents"))
      }
    }
    .containerBackground(for: .widget) { Color("$widgetBackground") }
  }

  private func message(_ text: String) -> some View {
    Text(text)
      .font(.subheadline)
      .foregroundStyle(.primary)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }

  private func statusText(_ agent: DigbyWidgetAgent) -> String {
    agent.status == "active" ? labels.active : agent.status == "stopped" ? labels.stopped : labels.paused
  }

  private func card(_ agent: DigbyWidgetAgent) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        if !agent.emoji.isEmpty { Text(agent.emoji).font(.title3) }
        Text(agent.name).font(.headline).lineLimit(family == .systemSmall ? 2 : 1).minimumScaleFactor(0.8)
      }
      Text(statusText(agent))
        .font(.caption.weight(.semibold))
        .foregroundStyle(agent.status == "active" ? Color("$accent") : Color("digbyWarning"))
      Spacer(minLength: 0)
      HStack(spacing: 16) {
        count(agent.findings, labels.findings)
        count(agent.approvals, labels.approvals)
      }
      lastActivity(agent)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }

  private func count(_ value: Int, _ label: String) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      Text("\(value)").font(.title2.weight(.bold)).monospacedDigit()
      Text(label).font(.caption2).foregroundStyle(Color("digbyMuted")).lineLimit(1)
    }
  }

  @ViewBuilder
  private func lastActivity(_ agent: DigbyWidgetAgent) -> some View {
    if let date = agent.lastActivityDate {
      let formatter: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.locale = locale
        f.unitsStyle = .short
        return f
      }()
      Text("\(labels.lastActivity) · \(formatter.localizedString(for: date, relativeTo: entry.date))")
        .font(.caption2).foregroundStyle(Color("digbyMuted")).lineLimit(1)
    } else {
      Text(labels.never).font(.caption2).foregroundStyle(Color("digbyMuted")).lineLimit(1)
    }
  }
}

struct AgentWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: DigbyShared.widgetKind, intent: SelectAgentIntent.self, provider: AgentProvider()) { entry in
      AgentWidgetView(entry: entry)
    }
    .configurationDisplayName("Digby agent")
    .description("An agent's status, open findings and approvals at a glance.")
    .supportedFamilies([.systemSmall, .systemMedium])
  }
}

@main
struct DigbyWidgetBundle: WidgetBundle {
  var body: some Widget {
    AgentWidget()
    if #available(iOS 16.2, *) {
      BrowserLiveActivityWidget()
    }
  }
}
