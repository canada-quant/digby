import ActivityKit
import SwiftUI
import WidgetKit

/// iOS Dynamic Island & Lock Screen Live Activity for Digby's autonomous
/// browser sessions. Shows live browsing progress and flashes an interactive
/// deep link straight to the takeover sheet when login / 2FA / CAPTCHA needs
/// the user.
@available(iOS 16.2, *)
struct BrowserLiveActivityWidget: Widget {
  private func deepLinkURL(for attributes: DigbyBrowserActivityAttributes, needsTakeover: Bool) -> URL {
    let suffix = needsTakeover ? "?browser=takeover" : "?browser=open"
    if !attributes.chatId.isEmpty,
       let url = URL(string: "digby://chat/\(attributes.chatId)\(suffix)") {
      return url
    }
    return URL(string: "digby://chats")!
  }

  var body: some WidgetConfiguration {
    ActivityConfiguration(for: DigbyBrowserActivityAttributes.self) { context in
      let state = context.state
      let accentColor: Color = state.needsTakeover ? .orange : .blue

      HStack(spacing: 12) {
        ZStack {
          Circle()
            .fill(accentColor.opacity(0.16))
            .frame(width: 38, height: 38)
          Image(systemName: state.needsTakeover ? "hand.tap.fill" : "globe")
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(accentColor)
        }

        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(state.needsTakeover ? "Your turn in Digby" : "Digby is browsing")
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(.primary)
            Spacer(minLength: 4)
            if state.step > 0 && !state.needsTakeover {
              Text("Step \(state.step)")
                .font(.caption2.weight(.semibold))
                .monospacedDigit()
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(accentColor.opacity(0.15), in: Capsule())
                .foregroundStyle(accentColor)
            }
          }
          Text(state.needsTakeover ? (state.reason ?? state.status) : "\(state.domain) · \(state.status)")
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(2)
        }

        if state.needsTakeover {
          Text("Take over")
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color.orange, in: Capsule())
            .foregroundStyle(.white)
        }
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 13)
      .widgetURL(deepLinkURL(for: context.attributes, needsTakeover: state.needsTakeover))
      .activityBackgroundTint(Color("$widgetBackground"))
      .activitySystemActionForegroundColor(accentColor)
    } dynamicIsland: { context in
      let state = context.state
      let accentColor: Color = state.needsTakeover ? .orange : .blue

      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          HStack(spacing: 6) {
            Image(systemName: state.needsTakeover ? "hand.tap.fill" : "globe")
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(accentColor)
            Text(state.domain)
              .font(.caption.weight(.semibold))
              .lineLimit(1)
          }
        }
        DynamicIslandExpandedRegion(.trailing) {
          if state.needsTakeover {
            Text("Take over")
              .font(.caption2.weight(.bold))
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(Color.orange, in: Capsule())
              .foregroundStyle(.white)
          } else if state.step > 0 {
            Text("Step \(state.step)")
              .font(.caption2.weight(.semibold))
              .monospacedDigit()
              .foregroundStyle(.secondary)
          }
        }
        DynamicIslandExpandedRegion(.bottom) {
          Text(state.needsTakeover ? (state.reason ?? "Tap to interact directly in Digby Browser.") : state.status)
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      } compactLeading: {
        Image(systemName: state.needsTakeover ? "hand.tap.fill" : "globe")
          .foregroundStyle(accentColor)
      } compactTrailing: {
        if state.needsTakeover {
          Text("Tap")
            .font(.caption2.weight(.bold))
            .foregroundStyle(.orange)
        } else if state.step > 0 {
          Text("\(state.step)")
            .font(.caption2.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(.secondary)
        } else {
          Image(systemName: "ellipsis")
            .foregroundStyle(.secondary)
        }
      } minimal: {
        Image(systemName: state.needsTakeover ? "hand.tap.fill" : "globe")
          .foregroundStyle(accentColor)
      }
      .widgetURL(deepLinkURL(for: context.attributes, needsTakeover: state.needsTakeover))
      .keylineTint(accentColor)
    }
  }
}
