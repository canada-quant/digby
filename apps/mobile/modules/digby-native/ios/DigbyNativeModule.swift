import ActivityKit
import ExpoModulesCore
import UIKit

/// Local iOS Expo module for Digby:
///   1. Native Safari/WebKit (`WKWebView`) agentic browser view (`DigbyBrowserWebView`)
///   2. Screen keep-awake toggle while an agent browser run is actively driving
///   3. ActivityKit Live Activities / Dynamic Island lifecycle + APNs token updates
public final class DigbyNativeModule: Module {
  private var activeActivityId: String?

  public func definition() -> ModuleDefinition {
    Name("DigbyNative")

    Events("onLiveActivityPushToken")

    // MARK: - Screen Keep-Awake (zero extra deps)

    Function("setKeepScreenAwake") { (enabled: Bool) in
      DispatchQueue.main.async {
        UIApplication.shared.isIdleTimerDisabled = enabled
      }
    }

    // MARK: - Native Browser Imperative Controls

    Function("browserLoadUrl") { (url: String) in
      DispatchQueue.main.async {
        DigbyBrowserWebView.activeInstance?.loadUrl(url)
      }
    }

    Function("browserGoBack") {
      DispatchQueue.main.async {
        DigbyBrowserWebView.activeInstance?.goBack()
      }
    }

    Function("browserGoForward") {
      DispatchQueue.main.async {
        DigbyBrowserWebView.activeInstance?.goForward()
      }
    }

    Function("browserReload") {
      DispatchQueue.main.async {
        DigbyBrowserWebView.activeInstance?.reload()
      }
    }

    Function("browserStopLoading") {
      DispatchQueue.main.async {
        DigbyBrowserWebView.activeInstance?.stopLoading()
      }
    }

    Function("browserExecuteAction") { (cmdId: String, actionJson: String) -> Bool in
      guard let view = DigbyBrowserWebView.activeInstance else {
        return false
      }
      view.executeAgentAction(cmdId: cmdId, actionJson: actionJson)
      return true
    }

    // MARK: - iOS Live Activities / Dynamic Island (ActivityKit)

    Function("startBrowserLiveActivity") { (runId: String, chatId: String, domain: String, status: String, step: Int) -> Bool in
      guard #available(iOS 16.2, *) else { return false }
      guard ActivityAuthorizationInfo().areActivitiesEnabled else { return false }
      let attrs = DigbyBrowserActivityAttributes(runId: runId, chatId: chatId)
      let state = DigbyBrowserActivityAttributes.ContentState(
        domain: domain,
        status: status,
        step: step,
        needsTakeover: false,
        reason: nil
      )
      do {
        // End any stale Digby browser activity first so only one Dynamic Island pill is live.
        for existing in Activity<DigbyBrowserActivityAttributes>.activities {
          let endState = DigbyBrowserActivityAttributes.ContentState(
            domain: existing.content.state.domain,
            status: "Done",
            step: existing.content.state.step,
            needsTakeover: false,
            reason: nil
          )
          Task { await existing.end(.init(state: endState, staleDate: nil), dismissalPolicy: .immediate) }
        }
        let activity = try Activity<DigbyBrowserActivityAttributes>.request(
          attributes: attrs,
          content: .init(state: state, staleDate: nil),
          pushType: .token
        )
        self.activeActivityId = activity.id
        Task { [weak self] in
          for await tokenData in activity.pushTokenUpdates {
            let hex = tokenData.map { String(format: "%02x", $0) }.joined()
            if !hex.isEmpty {
              self?.sendEvent("onLiveActivityPushToken", [
                "runId": runId,
                "token": hex,
              ])
            }
          }
        }
        return true
      } catch {
        return false
      }
    }

    Function("updateBrowserLiveActivity") { (runId: String, domain: String, status: String, step: Int, needsTakeover: Bool, reason: String?) in
      guard #available(iOS 16.2, *) else { return }
      let nextState = DigbyBrowserActivityAttributes.ContentState(
        domain: domain,
        status: status,
        step: step,
        needsTakeover: needsTakeover,
        reason: reason
      )
      for activity in Activity<DigbyBrowserActivityAttributes>.activities where activity.attributes.runId == runId || activity.id == self.activeActivityId {
        Task {
          await activity.update(.init(state: nextState, staleDate: nil))
        }
      }
    }

    Function("endBrowserLiveActivity") { (runId: String, finalStatus: String) in
      guard #available(iOS 16.2, *) else { return }
      for activity in Activity<DigbyBrowserActivityAttributes>.activities where runId.isEmpty || activity.attributes.runId == runId || activity.id == self.activeActivityId {
        let endState = DigbyBrowserActivityAttributes.ContentState(
          domain: activity.content.state.domain,
          status: finalStatus,
          step: activity.content.state.step,
          needsTakeover: false,
          reason: nil
        )
        Task {
          await activity.end(.init(state: endState, staleDate: nil), dismissalPolicy: .after(.now + 5))
        }
      }
      self.activeActivityId = nil
    }

    // MARK: - Embedded Native WebView Component

    View(DigbyBrowserWebView.self) {
      Events("onStateChange", "onAgentResult", "onOAuthBlocked")

      Prop("desktopMode") { (view: DigbyBrowserWebView, enabled: Bool?) in
        view.setDesktopMode(enabled ?? false)
      }
    }
  }
}
