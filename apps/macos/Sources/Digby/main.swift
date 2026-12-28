import Cocoa
import WebKit
import AuthenticationServices

// The app opens here. Digby hosts and OAuth sign-in flows load inside the main
// web view; external links clicked by the user open side-by-side in the native
// Safari/WebKit (`WKWebView`) Sidebar Browser — never replacing Digby and never
// using a cross-origin iframe.
private var homeURL: URL { DigbyServerConfig.shared.homeURL }
private var updateFeedURL: URL { DigbyServerConfig.shared.originURL.appendingPathComponent("desktop-latest.json") }
private let downloadExtensions: Set<String> = ["pkg", "dmg", "zip", "exe", "msi"]

private func hostMatches(_ host: String, domain: String) -> Bool {
    let h = host.lowercased()
    return h == domain || h.hasSuffix("." + domain)
}

private func keepInApp(_ host: String) -> Bool {
    return DigbyServerConfig.shared.isAppHost(host)
        || hostMatches(host, domain: "google.com")            // sign-in / Workspace OAuth
        || hostMatches(host, domain: "microsoftonline.com")   // Microsoft 365 OAuth
        || hostMatches(host, domain: "login.live.com")        // Microsoft personal OAuth
        || hostMatches(host, domain: "github.com")            // sign-in OAuth
        || hostMatches(host, domain: "githubusercontent.com")
        || hostMatches(host, domain: "apple.com")
}

/// True when a URL belongs to a known interactive OAuth sign-in provider flow
/// that must stay in the main web view's popup session rather than opening as a
/// readable page in the side-by-side native sidebar browser.
private func isOAuthURL(_ url: URL) -> Bool {
    guard let host = url.host?.lowercased() else { return false }
    if DigbyServerConfig.shared.isAppHost(host) { return true }
    let path = url.path.lowercased()
    if host == "accounts.google.com" || host == "appleid.apple.com" || host == "login.microsoftonline.com" || host == "login.live.com" { return true }
    if hostMatches(host, domain: "github.com") && (path.hasPrefix("/login") || path.hasPrefix("/sessions")) { return true }
    return false
}

private func appVersion() -> String {
    return Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler, NSWindowDelegate, NSSplitViewDelegate, NSMenuDelegate, ASWebAuthenticationPresentationContextProviding {
    private var window: NSWindow!
    private var splitView: NSSplitView!
    private var webView: WKWebView!
    private var sidebarBrowser: SidebarBrowserController!
    // Dedicated isolated GUI window for zero-Terminal local self-host setup & updates.
    private var setupWindowController: SelfHostSetupWindowController?
    // One-shot access token handoff from local first-admin bootstrap into WKWebView localStorage.
    private var pendingBootstrapAccessToken: (origin: String, token: String)?
    private var sidebarOpen = false
    private let titlebarLiveButton = NSButton()
    private let titlebarBrowserButton = NSButton()
    private let titlebarNewTabButton = NSButton()
    private var liveCoalescer = UtteranceCoalescer(coalesceWindowSeconds: 0.85)
    private var liveCoalesceWork: DispatchWorkItem?
    private var sidebarStateDispatchScheduled = false
    /// One doctor CLI run at a time (a page that spams the bridge must not
    /// spawn a pile of helper processes).
    private var doctorRunInFlight = false
    private var savedSidebarWidth: CGFloat {
        get {
            let v = UserDefaults.standard.double(forKey: "sidebarBrowserWidth")
            return v >= 340 ? CGFloat(v) : 520
        }
        set { UserDefaults.standard.set(Double(newValue), forKey: "sidebarBrowserWidth") }
    }

    // Destination we picked for the in-flight download (one .pkg/.dmg at a time).
    private var pendingDownloadDest: URL?
    // Active native macOS OAuth session (ASWebAuthenticationSession, G03).
    private var activeAuthSession: ASWebAuthenticationSession?
    // Voice conversation + system-wide Digby dictation & rewrite controller.
    private var voice: VoiceController!
    // Bot-free local meeting audio capture controller (macOS 13.0+, ScreenCaptureKit + transcribe.cpp).
    private var localMeetingCaptureStorage: AnyObject?
    // System-wide global hotkey monitor (Option hold/toggle + Carbon ⇧⌘Space/⌃⇧Space).
    private let globalDictation = GlobalDictationMonitor()
    // Menu bar status item so Digby Voice is always reachable from any app.
    private var statusItem: NSStatusItem?
    private let statusBarStateItem = NSMenuItem()
    private let statusBarMeetingItem = NSMenuItem()
    private let statusBarAxItem = NSMenuItem()
    private let statusBarScreenItem = NSMenuItem()
    private let statusBarCalItem = NSMenuItem()
    // Cached Digby Bearer token for background cloud voice rewrites.
    private var cachedAccessToken: String?
    // Menu items kept in sync with live local meeting & Teach Digby states.
    private let localMeetingMenuItem = NSMenuItem()
    private let teachDemoMenuItem = NSMenuItem()
    // Disabled menu item at the bottom of the Voice menu showing live status.
    private let voiceStatusItem = NSMenuItem()
    // Local keyboard monitors (active while Digby is frontmost).
    private var ctrlShiftSpaceMonitor: Any?
    private var flagsMonitor: Any?
    // Hold-to-talk + double-tap lock state for Option shortcut.
    private var optionHeld = false
    private var optionPressTime: Date?
    private var lastOptionTapTime: Date?
    private var optionLocked = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        if relocateToApplicationsIfNeeded() { return }
        ManualAXTracker.shared.restoreAfterCrash()


        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.mediaTypesRequiringUserActionForPlayback = .video

        // Advertise native desktop capabilities: iMessage setup, native on-device
        // dictation, native Safari/WebKit sidebar browser (replaces iframe),
        // agent-driven native sidebar browser (v0.2.1+), GitHub Releases updater
        // (v0.2.2+), and native Voice Settings.
        let rawDeviceName = (Host.current().localizedName ?? ProcessInfo.processInfo.hostName)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let deviceNameJson: String = {
            guard !rawDeviceName.isEmpty,
                  let data = try? JSONSerialization.data(withJSONObject: [rawDeviceName]),
                  let arr = String(data: data, encoding: .utf8),
                  arr.count >= 2 else { return "null" }
            return String(arr.dropFirst().dropLast())
        }()
        let voiceSettingsSnapshot = VoiceSettingsStore.shared.settings
        let hasLocalGhostModel = TranscribeEngine.shared.isLibraryAvailable
            && ModelManager.shared.resolvedModelURL(for: voiceSettingsSnapshot) != nil
        let flag = WKUserScript(
            source: "window.__digbyDesktop = { version: \"\(appVersion())\", platform: \"mac\", deviceName: \(deviceNameJson), canSetupIMessage: true, canDictate: true, canManageSelfHost: true, canGhostVoiceScope: true, canGhostLocalDictate: \(hasLocalGhostModel ? "true" : "false"), canSystemDictate: true, canVoiceRewrite: true, canCalendarBridge: true, canSidebarBrowser: true, canSidebarTabs: true, canSidebarAgent: true, canVoiceSettings: true, canLocalMeetingCapture: true, canDoctorCard: true, canNativeOAuth: true, canTeachDemo: true, canCrossAppTeach: true, canInstantLocalLane: true, canLocalMCP: true, canPracticeSandbox: true, canLatencyTrace: true, canPermissionHelper: true, canSecureFieldMask: true, canDesktopLiveWS: true, canDigbyLiveHUD: true, canDigbyLiveOverlay: true, canAnnotationOverlay: true, canVisualApproval: true, canInstantTakeover: true, canNativeHandsFree: true, canNativeTTS: true };",
            injectionTime: .atDocumentStart, forMainFrameOnly: false)
        config.userContentController.addUserScript(flag)
        config.userContentController.add(self, name: "digby")

        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 860), configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "Digby"
        window.setFrameAutosaveName("DigbyMainWindow")
        window.minSize = NSSize(width: 720, height: 560)
        window.delegate = self

        // Side-by-side split view: Digby on the left, collapsible native Safari
        // Sidebar Browser on the right.
        splitView = NSSplitView(frame: window.contentView!.bounds)
        splitView.autoresizingMask = [.width, .height]
        splitView.isVertical = true
        splitView.dividerStyle = .thin
        splitView.delegate = self

        sidebarBrowser = SidebarBrowserController(hostWindow: window)
        sidebarBrowser.onClose = { [weak self] in
            self?.closeSidebarBrowser()
        }
        sidebarBrowser.onAgentTakeOver = { [weak self] runId in
            self?.dispatchSidebarControlEvent(action: "takeOver", runId: runId)
        }
        sidebarBrowser.onAgentHandBack = { [weak self] runId in
            self?.dispatchSidebarControlEvent(action: "handBack", runId: runId)
        }
        sidebarBrowser.onTeachDemoUpdate = { [weak self] payload in
            self?.updateTeachDemoMenuItem()
            self?.dispatchTeachDemoEvent(payload)
        }
        sidebarBrowser.onStateChange = { [weak self] in
            self?.updateTitlebarBrowserControls()
            self?.scheduleSidebarBrowserStateDispatch()
        }

        splitView.addArrangedSubview(webView)
        window.contentView = splitView
        setupTitlebarBrowserAccessory()
        window.center()
        window.makeKeyAndOrderFront(nil)

        voice = VoiceController(webView: webView, window: window)
        voice.onStatusChange = { [weak self] s in
            // Update Voice menu & menu-bar status ONLY — never flash voice status in window.title!
            self?.voiceStatusItem.title = "Status: \(s)"
            self?.statusBarStateItem.title = "Status: \(s)"
        }
        voice.onStateChange = { [weak self] st in
            self?.updateStatusBarIcon(for: st)
        }
        voice.isSidebarFocusedProvider = { [weak self] in
            guard let self = self, self.sidebarOpen else { return false }
            guard let responder = self.window.firstResponder as? NSView else { return false }
            return responder.isDescendant(of: self.sidebarBrowser.containerView)
        }
        voice.authTokenProvider = { [weak self] completion in
            self?.fetchAccessToken(completion: completion)
        }
        voice.authTokenRefreshProvider = { [weak self] completion in
            self?.refreshAccessToken(completion: completion)
        }
        voice.onHandsFreeInstantCommand = { spoken in
            return InstantCommandRouter.shared.tryExecute(spoken)
        }
        voice.onLiveOverlayUtterance = { [weak self] text in
            self?.handleLiveOverlaySpeechUtterance(text)
        }
        voice.onLiveOverlayStopCommand = { [weak self] _ in
            self?.stopActiveLiveTurn(reason: "Stopped")
        }
        voice.onLiveOverlayStateChange = { [weak self] active, phase in
            guard let self = self else { return }
            self.updateTitlebarLiveControl()
            self.dispatchLiveOverlayState(active: DigbyLiveHUD.shared.isVisible || active, phase: phase)
        }
        CrossAppTeachRecorder.shared.onStepRecorded = { [weak self] step in
            guard let data = try? JSONSerialization.data(withJSONObject: ["recording": true, "step": step.toJSON()]),
                  let json = String(data: data, encoding: .utf8) else { return }
            let js = "window.dispatchEvent(new CustomEvent('digby:cross-app-teach', { detail: \(json) }));"
            self?.evaluateJSOnMain(js)
        }

        buildMenu()
        setupStatusBarItem()
        CalendarBridge.shared.start()
        DesktopLiveTransport.shared.authTokenProvider = { [weak self] completion in
            self?.fetchAccessToken(completion: completion)
        }
        DesktopLiveTransport.shared.authTokenRefreshProvider = { [weak self] completion in
            self?.refreshAccessToken(completion: completion)
        }
        DesktopLiveTransport.shared.onStateChange = { [weak self] st in
            let js = "window.dispatchEvent(new CustomEvent('digby:desktop-live-state', { detail: { state: '\(st.rawValue)' } }));"
            self?.evaluateJSOnMain(js)
        }
        DesktopLiveTransport.shared.onSpeakOverlayReply = { [weak self] text, ghost in
            guard let self = self, DigbyLiveHUD.shared.speakRepliesEnabled else { return }
            self.voice?.speakLiveOverlayReply(text, ghost: ghost)
        }
        DesktopLiveTransport.shared.onLiveTurnStateChange = { [weak self] running, _, title in
            guard let self = self else { return }
            let voiceLive = self.voice?.isLiveOverlayVoiceActive ?? false
            let phase = running ? "thinking" : (voiceLive ? "listening" : "idle")
            self.updateTitlebarLiveControl()
            self.dispatchLiveOverlayState(active: DigbyLiveHUD.shared.isVisible, phase: phase, title: title)
        }
        TakeoverMonitor.shared.shouldTriggerHumanTakeover = {
            return TakeoverMonitor.shouldPauseForHumanInput(
                isLiveTurnActive: DesktopLiveTransport.shared.isLiveTurnActive,
                liveMode: DesktopLiveTransport.shared.activeLiveMode,
                isActivelyDriving: DesktopActuator.shared.isActivelyDriving
            )
        }
        TakeoverMonitor.shared.onSingleEscape = {
            NativeTTSPlayer.shared.bargeInStop()
            AnnotationOverlayController.shared.clearAll()
            DigbyLiveHUD.shared.clearReplies()
        }
        TakeoverMonitor.shared.onDoubleEscape = { [weak self] in
            self?.stopActiveLiveTurn(reason: "Stopped")
            DigbyLiveHUD.shared.show(phase: .paused(reason: "Stopped"))
            DigbyNotifications.shared.post(
                title: "Digby Live Stopped",
                body: "Double-Escape cancelled desktop control and released all inputs.",
                category: .takeoverStopped
            )
            let js = "window.dispatchEvent(new CustomEvent('digby:live-takeover', { detail: { reason: 'doubleEscape' } }));"
            self?.evaluateJSOnMain(js)
        }
        TakeoverMonitor.shared.onHumanTakeover = { [weak self] reason in
            if reason != .doubleEscape {
                self?.stopActiveLiveTurn(reason: reason.rawValue)
                DigbyLiveHUD.shared.show(phase: .paused(reason: reason.rawValue))
            }
            let js = "window.dispatchEvent(new CustomEvent('digby:live-takeover', { detail: { reason: '\(reason.rawValue)' } }));"
            self?.evaluateJSOnMain(js)
        }
        DigbyLiveHUD.shared.onStop = { [weak self] in
            self?.stopActiveLiveTurn(reason: "Stopped")
        }
        DigbyLiveHUD.shared.onClose = { [weak self] in
            self?.stopDigbyLiveOverlay()
        }
        DigbyLiveHUD.shared.onToggleMic = { [weak self] in
            guard let self = self else { return }
            let ghost = self.voice?.activeGhostMode ?? false
            self.voice?.toggleLiveOverlayVoice(ghost: ghost)
        }
        DigbyLiveHUD.shared.onModeChanged = { [weak self] mode in
            guard let self = self else { return }
            let voiceLive = self.voice?.isLiveOverlayVoiceActive ?? false
            self.dispatchLiveOverlayState(
                active: DigbyLiveHUD.shared.isVisible,
                phase: voiceLive ? "listening" : "idle",
                mode: mode.rawValue
            )
        }
        DigbyLiveHUD.shared.onToggleSpeakReplies = { [weak self] enabled in
            self?.voice?.speakReplies = enabled
            if !enabled {
                NativeTTSPlayer.shared.bargeInStop()
            }
        }
        DigbyLiveHUD.shared.onSubmitText = { [weak self] text in
            self?.routeLiveOverlayPrompt(text)
        }
        installCtrlShiftSpaceAlias()
        installModifierDictationMonitor()
        installSystemWideDictationMonitor()
        if DigbyServerConfig.shared.hasConfiguredServer {
            webView.load(URLRequest(url: homeURL))
            DesktopLiveTransport.shared.start()
            if DigbyServerConfig.shared.isLoopbackOrigin {
                probeLocalServerOnLaunch()
            }
        } else {
            openSelfHostSetup(focusUpdate: false)
        }
        NSApp.activate(ignoringOtherApps: true)
        checkForUpdate()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// When macOS System Settings terminates Digby to apply a Screen Recording
    /// toggle, automatically schedule a clean relaunch (honors manual ⌘Q quits).
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        PermissionHelper.handleSystemSettingsTerminateIfNeeded()
        return .terminateNow
    }

    func applicationWillTerminate(_ notification: Notification) {
        if #available(macOS 13.0, *),
           let meetingCapture = localMeetingCaptureStorage as? LocalMeetingCaptureController,
           meetingCapture.isCapturing {
            meetingCapture.stop(completion: nil)
        }
        PermissionHelper.shared.close()
        TakeoverMonitor.shared.stop()
        ApprovalCardController.shared.dismiss()
        AnnotationOverlayController.shared.clearAll()
        DigbyLiveHUD.shared.hide()
        DesktopLiveTransport.shared.stop()
        LocalMCPServer.shared.stop()
        VoiceProcessingAECSession.shared.stop()
        ManualAXTracker.shared.restoreAll()
        CalendarBridge.shared.stop()
        globalDictation.stop()
        LocalKokoroTTS.shared.unloadSync()
        TranscribeEngine.shared.unloadModelSync()
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
        return true
    }

    // ── Custom URL scheme handoff (digby://connect?server=... & digby://manage) ──
    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            handleDeepLink(url)
        }
    }

    private func handleDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "digby" else { return }
        let host = (url.host ?? "").lowercased()
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        if host == "manage" || host == "setup" || host == "update" {
            openSelfHostSetup(focusUpdate: host == "update")
            return
        }
        if host == "connect" {
            guard let rawServer = comps?.queryItems?.first(where: { $0.name == "server" })?.value,
                  let normalized = DigbyServerConfig.normalizeOrigin(rawServer) else {
                openSelfHostSetup(focusUpdate: false)
                return
            }
            let targetOrigin = normalized.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if DigbyServerConfig.shared.hasConfiguredServer && DigbyServerConfig.shared.originString == targetOrigin {
                window.makeKeyAndOrderFront(nil)
                NSApp.activate(ignoringOtherApps: true)
                return
            }
            let alert = NSAlert()
            alert.messageText = "Connect Digby to this server?"
            alert.informativeText = "Open your self-hosted Digby instance at \(targetOrigin) inside Digby for Mac?"
            alert.addButton(withTitle: "Connect")
            alert.addButton(withTitle: "Cancel")
            NSApp.activate(ignoringOtherApps: true)
            guard alert.runModal() == .alertFirstButtonReturn else { return }
            if DigbyServerConfig.shared.setServerOrigin(targetOrigin) {
                cachedAccessToken = nil
                DesktopLiveTransport.shared.stop()
                setupWindowController?.closeWindow()
                window.makeKeyAndOrderFront(nil)
                webView.load(URLRequest(url: DigbyServerConfig.shared.homeURL))
            }
        }
    }

    // MARK: - Native Sidebar Browser (NSSplitView + Titlebar Toggle)

    private func setupTitlebarBrowserAccessory() {
        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .trailing

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 244, height: 28))

        titlebarLiveButton.translatesAutoresizingMaskIntoConstraints = false
        titlebarLiveButton.bezelStyle = .rounded
        titlebarLiveButton.controlSize = .small
        titlebarLiveButton.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        titlebarLiveButton.title = "Live"
        titlebarLiveButton.imagePosition = .imageLeading
        titlebarLiveButton.toolTip = "Toggle Digby Live Overlay (⌥Space)"
        titlebarLiveButton.target = self
        titlebarLiveButton.action = #selector(toggleDigbyLiveHUD)
        if let img = NSImage(systemSymbolName: "waveform.circle.fill", accessibilityDescription: "Digby Live") {
            titlebarLiveButton.image = img.withSymbolConfiguration(.init(pointSize: 11.5, weight: .semibold))
        }

        titlebarNewTabButton.translatesAutoresizingMaskIntoConstraints = false
        titlebarNewTabButton.bezelStyle = .rounded
        titlebarNewTabButton.controlSize = .small
        titlebarNewTabButton.toolTip = "New In-App Browser Tab (⌥⌘T)"
        titlebarNewTabButton.target = self
        titlebarNewTabButton.action = #selector(newSidebarBrowserTab)
        if let img = NSImage(systemSymbolName: "plus", accessibilityDescription: "New Browser Tab") {
            titlebarNewTabButton.image = img.withSymbolConfiguration(.init(pointSize: 11, weight: .semibold))
        } else {
            titlebarNewTabButton.title = "+"
        }
        titlebarNewTabButton.isHidden = true

        titlebarBrowserButton.translatesAutoresizingMaskIntoConstraints = false
        titlebarBrowserButton.bezelStyle = .rounded
        titlebarBrowserButton.controlSize = .small
        titlebarBrowserButton.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        titlebarBrowserButton.imagePosition = .imageLeading
        titlebarBrowserButton.toolTip = "Toggle In-App Sidebar Browser (⇧⌘B)"
        titlebarBrowserButton.target = self
        titlebarBrowserButton.action = #selector(toggleSidebarBrowser)
        if let img = NSImage(systemSymbolName: "sidebar.right", accessibilityDescription: "In-App Browser") {
            titlebarBrowserButton.image = img.withSymbolConfiguration(.init(pointSize: 11.5, weight: .medium))
        }

        container.addSubview(titlebarLiveButton)
        container.addSubview(titlebarNewTabButton)
        container.addSubview(titlebarBrowserButton)

        NSLayoutConstraint.activate([
            titlebarBrowserButton.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -8),
            titlebarBrowserButton.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            titlebarNewTabButton.trailingAnchor.constraint(equalTo: titlebarBrowserButton.leadingAnchor, constant: -4),
            titlebarNewTabButton.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            titlebarLiveButton.trailingAnchor.constraint(equalTo: titlebarNewTabButton.leadingAnchor, constant: -6),
            titlebarLiveButton.centerYAnchor.constraint(equalTo: container.centerYAnchor),
        ])

        accessory.view = container
        window.addTitlebarAccessoryViewController(accessory)
        updateTitlebarBrowserControls()
        updateTitlebarLiveControl()
    }

    private func updateTitlebarLiveControl() {
        let update = { [weak self] in
            guard let self = self else { return }
            let voiceLive = self.voice?.isLiveOverlayVoiceActive ?? false
            let liveOn = DigbyLiveHUD.shared.isVisible || voiceLive
            self.titlebarLiveButton.title = liveOn ? "Live ●" : "Live"
            self.titlebarLiveButton.contentTintColor = liveOn ? .systemCyan : .labelColor
        }
        if Thread.isMainThread { update() } else { DispatchQueue.main.async(execute: update) }
    }

    private func updateTitlebarBrowserControls() {
        let update = { [weak self] in
            guard let self = self, let sidebar = self.sidebarBrowser else { return }
            let count = sidebar.tabCount
            self.titlebarBrowserButton.title = count > 1 ? "Browser (\(count))" : "Browser"
            self.titlebarBrowserButton.contentTintColor = self.sidebarOpen ? .controlAccentColor : .labelColor
            self.titlebarNewTabButton.isHidden = !self.sidebarOpen
        }
        if Thread.isMainThread { update() } else { DispatchQueue.main.async(execute: update) }
    }

    private func scheduleSidebarBrowserStateDispatch() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, !self.sidebarStateDispatchScheduled else { return }
            self.sidebarStateDispatchScheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                guard let self = self else { return }
                self.sidebarStateDispatchScheduled = false
                self.dispatchSidebarBrowserStateNow()
            }
        }
    }

    private func dispatchSidebarBrowserStateNow() {
        guard let sidebar = sidebarBrowser else { return }
        let payload = sidebar.statePayload(open: sidebarOpen)
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.dispatchEvent(new CustomEvent('digby:sidebar-browser-state', { detail: \(json) }));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func ensureSidebarBrowserVisible() {
        if !sidebarOpen {
            sidebarOpen = true
            let desiredSidebar = min(savedSidebarWidth, max(360, splitView.bounds.width * 0.45))
            // Gently widen window if it's too narrow to comfortably show both panes side-by-side.
            let minCombined: CGFloat = 520 + desiredSidebar
            if window.frame.width < minCombined, let screen = window.screen ?? NSScreen.main {
                let targetW = min(minCombined, screen.visibleFrame.width - 40)
                var f = window.frame
                let delta = targetW - f.width
                if delta > 0 {
                    f.size.width = targetW
                    f.origin.x = max(screen.visibleFrame.minX, f.origin.x - delta / 2)
                    window.setFrame(f, display: true, animate: true)
                }
            }
            splitView.addArrangedSubview(sidebarBrowser.containerView)
            splitView.adjustSubviews()
            let splitPos = max(500, splitView.bounds.width - desiredSidebar)
            splitView.setPosition(splitPos, ofDividerAt: 0)
            updateTitlebarBrowserControls()
            scheduleSidebarBrowserStateDispatch()
        }
    }

    private func openInSidebarBrowser(_ url: URL, preferNewTab: Bool = false, replaceActive: Bool = false) {
        ensureSidebarBrowserVisible()
        if replaceActive {
            sidebarBrowser.open(url: url)
        } else {
            sidebarBrowser.openSmart(url: url, preferNewTab: preferNewTab)
        }
    }

    private func handleSidebarBrowserAgent(cmdId: String, action: [String: Any]) {
        let name = (action["name"] as? String) ?? ""
        if name == "set_agent_status" {
            let mode = (action["mode"] as? String) ?? "idle"
            if mode == "driving" || mode == "takeover" {
                ensureSidebarBrowserVisible()
            }
            sidebarBrowser.setAgentStatus(
                mode: mode,
                runId: action["runId"] as? String,
                reason: action["reason"] as? String,
                tabIndex: (action["tabIndex"] as? NSNumber)?.intValue
            )
            return
        }
        ensureSidebarBrowserVisible()
        sidebarBrowser.executeAgentAction(action) { [weak self] payload in
            self?.deliverSidebarAgentResult(cmdId: cmdId, payload: payload)
        }
    }

    private func deliverSidebarAgentResult(cmdId: String, payload: [String: Any]) {
        var envelope = payload
        envelope["cmdId"] = cmdId
        guard let data = try? JSONSerialization.data(withJSONObject: envelope),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.dispatchEvent(new CustomEvent('digby:sidebar-agent-result', { detail: \(json) }));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func dispatchSidebarControlEvent(action: String, runId: String) {
        let obj: [String: Any] = ["action": action, "runId": runId]
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.dispatchEvent(new CustomEvent('digby:sidebar-agent-control', { detail: \(json) }));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func dispatchTeachDemoEvent(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.dispatchEvent(new CustomEvent('digby:demo-steps', { detail: \(json) }));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func handleStartTeachDemo(_ body: [String: Any]) {
        ensureSidebarBrowserVisible()
        var targetURL: URL? = nil
        if let raw = (body["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !raw.isEmpty {
            let normalized = raw.contains("://") ? raw : "https://\(raw)"
            if let u = URL(string: normalized),
               let scheme = u.scheme?.lowercased(),
               scheme == "http" || scheme == "https" {
                targetURL = u
            }
        }
        if targetURL == nil && sidebarBrowser.currentURL == nil {
            targetURL = URL(string: "https://duckduckgo.com")
        }
        sidebarBrowser.startTeachDemo(startUrl: targetURL)
        updateTeachDemoMenuItem()
    }

    private func handleStopTeachDemo() {
        _ = sidebarBrowser.stopTeachDemo()
        updateTeachDemoMenuItem()
    }

    @objc private func toggleTeachDemoFromMenu() {
        if sidebarBrowser.isTeaching {
            handleStopTeachDemo()
        } else {
            handleStartTeachDemo([:])
        }
    }

    private func updateTeachDemoMenuItem() {
        let update = { [weak self] in
            guard let self = self, let sidebar = self.sidebarBrowser else { return }
            self.teachDemoMenuItem.title = sidebar.isTeaching
                ? "Stop Teaching Digby"
                : "Teach Digby (Watch Me Once)"
        }
        if Thread.isMainThread { update() } else { DispatchQueue.main.async(execute: update) }
    }

    // MARK: - Native macOS OAuth (ASWebAuthenticationSession, G03)

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        return window
    }

    private func isDigbyOriginHost(_ host: String) -> Bool {
        let h = host.lowercased()
        return DigbyServerConfig.shared.isAppHost(h) || h == "localhost" || h == "127.0.0.1"
    }

    private func isDigbyGoogleOAuthStartURL(_ url: URL) -> Bool {
        guard let host = url.host, isDigbyOriginHost(host) else { return false }
        let path = url.path.lowercased()
        return path == "/api/auth/google/start"
            || path == "/api/digby/google/auth"
    }

    private func isGoogleAccountsOAuthURL(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased(), host == "accounts.google.com" else { return false }
        let path = url.path.lowercased()
        return path.contains("/o/oauth2") || path.contains("/signin/oauth") || path.contains("/oauth")
    }

    private func hasQueryFlag(_ url: URL, name: String) -> Bool {
        guard let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }
        return items.contains { $0.name == name && ($0.value == "1" || $0.value?.lowercased() == "true") }
    }

    private func withQueryItem(_ url: URL, name: String, value: String) -> URL {
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        var items = comps.queryItems ?? []
        if !items.contains(where: { $0.name == name }) {
            items.append(URLQueryItem(name: name, value: value))
            comps.queryItems = items
        }
        return comps.url ?? url
    }

    private func sanitizeCallbackScheme(_ raw: String?) -> String {
        guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !s.isEmpty,
              s != "http", s != "https", s != "javascript", s != "data", s != "file",
              s.range(of: #"^[a-z][a-z0-9+.-]{0,31}$"#, options: .regularExpression) != nil else {
            return "digby"
        }
        return s
    }

    private func resolveOriginBaseURL() -> URL {
        if let current = webView.url,
           let host = current.host, isDigbyOriginHost(host),
           let scheme = current.scheme, (scheme == "https" || scheme == "http") {
            var comps = URLComponents()
            comps.scheme = scheme
            comps.host = host
            comps.port = current.port
            if let base = comps.url { return base }
        }
        return homeURL
    }

    private func dispatchOAuthResultEvent(_ detail: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.dispatchEvent(new CustomEvent('digby:oauth-result', { detail: \(json) }));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    /// Launch a native macOS `ASWebAuthenticationSession` (prefersEphemeralWebBrowserSession = false
    /// so the user's Safari / Google session and passkeys work seamlessly without embedded WKWebView blocks).
    /// Returns `true` when the native sheet started; `false` when callers should fall back safely.
    @discardableResult
    private func startNativeOAuth(url: URL, callbackScheme rawScheme: String? = nil) -> Bool {
        guard let urlScheme = url.scheme?.lowercased(),
              urlScheme == "https" || urlScheme == "http" else {
            return false
        }

        let targetURL = isDigbyGoogleOAuthStartURL(url)
            ? withQueryItem(url, name: "desktop", value: "1")
            : url
        let scheme = sanitizeCallbackScheme(rawScheme)

        activeAuthSession?.cancel()
        activeAuthSession = nil

        let completion: ASWebAuthenticationSession.CompletionHandler = { [weak self] callbackURL, error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.activeAuthSession = nil
                if let cb = callbackURL {
                    self.handleNativeOAuthCallback(cb)
                    return
                }
                if let err = error {
                    let nsErr = err as NSError
                    let cancelled = nsErr.domain == ASWebAuthenticationSessionErrorDomain
                        && nsErr.code == ASWebAuthenticationSessionError.canceledLogin.rawValue
                    if cancelled {
                        self.dispatchOAuthResultEvent(["ok": false, "cancelled": true])
                    } else {
                        self.dispatchOAuthResultEvent(["ok": false, "error": err.localizedDescription])
                    }
                }
            }
        }

        let session: ASWebAuthenticationSession
        if #available(macOS 14.4, *) {
            session = ASWebAuthenticationSession(
                url: targetURL,
                callback: .customScheme(scheme),
                completionHandler: completion
            )
        } else {
            session = ASWebAuthenticationSession(
                url: targetURL,
                callbackURLScheme: scheme,
                completionHandler: completion
            )
        }
        session.presentationContextProvider = self
        // Share the user's normal Safari / Google sign-in session & passkeys smoothly.
        session.prefersEphemeralWebBrowserSession = false

        guard session.canStart else { return false }
        activeAuthSession = session
        if !session.start() {
            activeAuthSession = nil
            return false
        }
        return true
    }

    private func handleNativeOAuthCallback(_ callbackURL: URL) {
        let items = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let param: (String) -> String? = { name in
            items.first(where: { $0.name == name })?.value
        }

        let origin = resolveOriginBaseURL()
        var navigatedTo: String? = nil

        // Branch 1: Sign-in with Google handoff — load the backend callback inside
        // WKWebView with `handoff=1` so HttpOnly session cookies land directly in WKWebView.
        if let code = param("code"), !code.isEmpty,
           let state = param("state"), !state.isEmpty {
            var comps = URLComponents(url: origin, resolvingAgainstBaseURL: false)
            comps?.path = "/api/digby/google/callback"
            comps?.queryItems = [
                URLQueryItem(name: "code", value: code),
                URLQueryItem(name: "state", value: state),
                URLQueryItem(name: "handoff", value: "1"),
            ]
            if let handoffURL = comps?.url {
                navigatedTo = handoffURL.absoluteString
                webView.load(URLRequest(url: handoffURL))
            }
        } else if let redirect = param("redirect"),
                  redirect.hasPrefix("/"),
                  !redirect.hasPrefix("//"),
                  !redirect.contains("\\"),
                  redirect.rangeOfCharacter(from: .controlCharacters) == nil,
                  let target = URL(string: redirect, relativeTo: origin)?.absoluteURL {
            // Branch 2: Safe same-origin path redirect (e.g. /account?tab=integrations&google=connected).
            navigatedTo = target.absoluteString
            webView.load(URLRequest(url: target))
        }

        var detail: [String: Any] = [
            "ok": true,
            "callbackUrl": callbackURL.absoluteString,
        ]
        if let nav = navigatedTo { detail["navigatedTo"] = nav }
        dispatchOAuthResultEvent(detail)
        bringMainWindowToFront()
    }

    private func closeSidebarBrowser() {
        guard sidebarOpen else { return }
        let currentW = sidebarBrowser.containerView.frame.width
        if currentW >= 340 { savedSidebarWidth = currentW }
        sidebarOpen = false
        splitView.removeArrangedSubview(sidebarBrowser.containerView)
        sidebarBrowser.containerView.removeFromSuperview()
        splitView.adjustSubviews()
        updateTitlebarBrowserControls()
        scheduleSidebarBrowserStateDispatch()
    }

    @objc private func toggleSidebarBrowser() {
        if sidebarOpen {
            closeSidebarBrowser()
        } else {
            ensureSidebarBrowserVisible()
            if sidebarBrowser.currentURL == nil {
                sidebarBrowser.focusAddressBar()
            }
        }
    }

    @objc private func newSidebarBrowserTab() {
        ensureSidebarBrowserVisible()
        _ = sidebarBrowser.newTab(url: nil, activate: true, focusBar: true)
    }

    @objc private func closeSidebarBrowserTab() {
        guard sidebarOpen else { return }
        sidebarBrowser.closeActiveTab(allowCloseSidebar: true)
    }

    @objc private func nextSidebarBrowserTab() {
        guard sidebarOpen else { return }
        sidebarBrowser.selectNextTab()
    }

    @objc private func previousSidebarBrowserTab() {
        guard sidebarOpen else { return }
        sidebarBrowser.selectPreviousTab()
    }

    @objc private func focusSidebarAddressBar() {
        ensureSidebarBrowserVisible()
        sidebarBrowser.focusAddressBar()
    }

    // NSSplitViewDelegate: keep both panes usable and remember sidebar width.
    func splitView(_ splitView: NSSplitView, constrainMinCoordinate proposedMinimumPosition: CGFloat, ofSubviewAt dividerIndex: Int) -> CGFloat {
        return 460
    }

    func splitView(_ splitView: NSSplitView, constrainMaxCoordinate proposedMaximumPosition: CGFloat, ofSubviewAt dividerIndex: Int) -> CGFloat {
        return max(460, splitView.bounds.width - 340)
    }

    func splitViewDidResizeSubviews(_ notification: Notification) {
        if sidebarOpen {
            let w = sidebarBrowser.containerView.frame.width
            if w >= 340 { savedSidebarWidth = w }
        }
    }

    // MARK: - First-launch: move into /Applications

    private func relocateToApplicationsIfNeeded() -> Bool {
        let fm = FileManager.default
        let bundlePath = Bundle.main.bundlePath
        if bundlePath.hasPrefix("/Applications/") { return false }
        let fromDMG = bundlePath.hasPrefix("/Volumes/")
        let fromDownloads = bundlePath.contains("/Downloads/")
        guard fromDMG || fromDownloads else { return false }

        let alert = NSAlert()
        alert.messageText = "Move Digby to Applications?"
        alert.informativeText = "Digby works best from your Applications folder. Move it there now and launch it from there? (Recommended)"
        alert.addButton(withTitle: "Move to Applications")
        alert.addButton(withTitle: "Not Now")
        guard alert.runModal() == .alertFirstButtonReturn else { return false }

        let dest = "/Applications/Digby.app"
        do {
            if fm.fileExists(atPath: dest) { try fm.removeItem(atPath: dest) }
            try fm.copyItem(atPath: bundlePath, toPath: dest)
        } catch {
            let e = NSAlert()
            e.messageText = "Couldn't move Digby automatically"
            e.informativeText = "Please drag Digby into your Applications folder manually.\n\n(\(error.localizedDescription))"
            e.runModal()
            return false
        }

        var sh = "sleep 1; open \"\(dest)\""
        if fromDMG {
            let comps = bundlePath.split(separator: "/")
            if comps.count >= 2 { sh += "; hdiutil detach \"/Volumes/\(comps[1])\" -force" }
        }
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        task.arguments = ["-c", sh]
        try? task.run()

        NSApp.terminate(nil)
        return true
    }

    // MARK: - Menu Actions

    @objc private func reloadPage() { webView.reload() }
    @objc private func toggleDigbyLiveHUD() {
        if DigbyLiveHUD.shared.isVisible {
            stopDigbyLiveOverlay()
        } else {
            startDigbyLiveOverlay(ghost: voice?.activeGhostMode ?? false)
        }
    }

    private func startDigbyLiveOverlay(ghost: Bool = false) {
        let settings = VoiceSettingsStore.shared.settings
        let initialMode: DigbyLiveHUD.LiveMode
        switch settings.defaultLiveMode {
        case .guideOnly: initialMode = .guide
        case .backgroundOnly: initialMode = .background
        case .driveWithBackground: initialMode = .drive
        }
        DigbyLiveHUD.shared.setLiveMode(initialMode)
        DigbyLiveHUD.shared.setSpeakRepliesEnabled(voice?.speakReplies ?? true)
        DigbyLiveHUD.shared.show(phase: .listening)
        ScreenStreamManager.shared.ensureStreaming()
        DesktopLiveTransport.shared.start()
        DesktopLiveTransport.shared.reconnectIfNeeded()
        TakeoverMonitor.shared.start()
        voice?.startLiveOverlayVoice(ghost: ghost)
        updateTitlebarLiveControl()
        dispatchLiveOverlayState(active: true, phase: "listening", mode: initialMode.rawValue)
    }

    private func stopDigbyLiveOverlay() {
        liveCoalesceWork?.cancel()
        liveCoalesceWork = nil
        liveCoalescer.reset()
        voice?.stopLiveOverlayVoice()
        NativeTTSPlayer.shared.bargeInStop()
        DesktopLiveTransport.shared.sendLiveCancel(reason: "Closed")
        DesktopLiveTransport.shared.sendLiveReset()
        DesktopActuator.shared.cancelCurrentWork()
        TakeoverMonitor.shared.stop()
        AnnotationOverlayController.shared.clearAll()
        ApprovalCardController.shared.dismiss()
        DigbyLiveHUD.shared.hide()
        updateTitlebarLiveControl()
        dispatchLiveOverlayState(active: false, phase: "off")
    }

    private func stopActiveLiveTurn(reason: String) {
        liveCoalesceWork?.cancel()
        liveCoalesceWork = nil
        liveCoalescer.reset()
        NativeTTSPlayer.shared.bargeInStop()
        DesktopLiveTransport.shared.sendLiveCancel(reason: reason)
        DesktopActuator.shared.cancelCurrentWork()
        AnnotationOverlayController.shared.clearAll()
        ApprovalCardController.shared.dismiss()
        let micActive = voice?.isLiveOverlayVoiceActive ?? false
        if DigbyLiveHUD.shared.isVisible {
            DigbyLiveHUD.shared.show(phase: micActive ? .listening : .idle)
        }
        dispatchLiveOverlayState(
            active: DigbyLiveHUD.shared.isVisible,
            phase: micActive ? "listening" : "idle"
        )
    }

    private func dispatchLiveOverlayState(active: Bool, phase: String, mode: String? = nil, title: String? = nil) {
        var detail: [String: Any] = [
            "active": active,
            "phase": phase,
            "mode": mode ?? DigbyLiveHUD.shared.liveMode.rawValue,
        ]
        if let t = title, !t.isEmpty { detail["title"] = t }
        guard let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.dispatchEvent(new CustomEvent('digby:live-overlay-state', { detail: \(json) }));"
        evaluateJSOnMain(js)
    }
    @objc private func pushToTalkToggled() { voice.togglePushToTalk() }
    @objc private func openVoiceSettings() { VoiceSettingsWindowController.shared.show() }
    @objc private func speakRepliesToggled(_ sender: NSMenuItem) {
        voice.speakReplies = !voice.speakReplies
        sender.state = voice.speakReplies ? .on : .off
    }
    @objc private func goBack() { if webView.canGoBack { webView.goBack() } }
    @objc private func goForward() { if webView.canGoForward { webView.goForward() } }
    @objc private func goHome() { webView.load(URLRequest(url: homeURL)) }

    @objc private func promptChangeServer() {
        let alert = NSAlert()
        alert.messageText = "Change Digby Server URL"
        alert.informativeText = "Enter the https:// URL of your self-hosted Digby instance (or leave blank to reset to https://digby.ai)."
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 340, height: 24))
        input.stringValue = DigbyServerConfig.shared.originString
        input.placeholderString = DigbyServerConfig.defaultOriginString
        alert.accessoryView = input
        alert.addButton(withTitle: "Connect")
        alert.addButton(withTitle: "Reset to Default")
        alert.addButton(withTitle: "Cancel")
        let response = alert.runModal()
        if response == .alertThirdButtonReturn { return }
        if response == .alertSecondButtonReturn {
            cachedAccessToken = nil
            DesktopLiveTransport.shared.stop()
            DigbyServerConfig.shared.setServerOrigin(nil)
            webView.load(URLRequest(url: homeURL))
            return
        }
        let raw = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard DigbyServerConfig.shared.setServerOrigin(raw) else {
            let err = NSAlert()
            err.alertStyle = .warning
            err.messageText = "Invalid Server URL"
            err.informativeText = "Use an https:// URL (or http://localhost for local development)."
            err.runModal()
            return
        }
        cachedAccessToken = nil
        DesktopLiveTransport.shared.stop()
        webView.load(URLRequest(url: homeURL))
    }

    // ── Local Self-Host Server Management & First-Admin Bootstrap ────────────

    @objc private func openSelfHostSetupAction() {
        openSelfHostSetup(focusUpdate: false)
    }

    @objc private func updateLocalServerAction() {
        openSelfHostSetup(focusUpdate: true)
    }

    @objc private func startLocalServerAction() {
        SelfHostManager.shared.controlStack(action: "start") { [weak self] result in
            switch result {
            case .success:
                if DigbyServerConfig.shared.isLoopbackOrigin {
                    self?.webView.load(URLRequest(url: homeURL))
                    self?.probeLocalServerOnLaunch()
                }
            case .failure(let err):
                self?.showAlert("Could not start local Digby server", err.localizedDescription)
            }
        }
    }

    @objc private func stopLocalServerAction() {
        SelfHostManager.shared.controlStack(action: "stop") { [weak self] result in
            if case .failure(let err) = result {
                self?.showAlert("Could not stop local Digby server", err.localizedDescription)
            }
        }
    }

    @objc private func restartLocalServerAction() {
        SelfHostManager.shared.controlStack(action: "restart") { [weak self] result in
            switch result {
            case .success:
                if DigbyServerConfig.shared.isLoopbackOrigin {
                    self?.webView.load(URLRequest(url: homeURL))
                    self?.probeLocalServerOnLaunch()
                }
            case .failure(let err):
                self?.showAlert("Could not restart local Digby server", err.localizedDescription)
            }
        }
    }

    @objc private func openInstallFolderAction() {
        SelfHostManager.shared.openInstallFolderInFinder()
    }

    @objc private func resetAppSettingsAction() {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "Reset Digby App Settings?"
        alert.informativeText = "This clears the saved server URL, onboarding state, and in-app web session cookies/storage, then opens the Setup Wizard.\n\nYour local server files (~/digby) and Docker data are kept intact."
        alert.addButton(withTitle: "Reset & Open Setup Wizard")
        alert.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }

        pendingBootstrapAccessToken = nil
        cachedAccessToken = nil
        DesktopLiveTransport.shared.stop()
        DigbyServerConfig.shared.resetSavedSettings()
        let dataStore = webView.configuration.websiteDataStore
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        dataStore.removeData(ofTypes: types, modifiedSince: .distantPast) { [weak self] in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let blank = URL(string: "about:blank") {
                    self.webView.load(URLRequest(url: blank))
                }
                self.openSelfHostSetup(focusUpdate: false)
            }
        }
    }

    private func probeLocalServerOnLaunch() {
        SelfHostManager.shared.probeStatus { [weak self] status in
            guard let self = self, DigbyServerConfig.shared.isLoopbackOrigin else { return }
            if status.stackHealthy && status.adminKnown && !status.hasAdmin {
                self.openSelfHostSetup(focusUpdate: false, focusAdminRecovery: true)
            } else if !status.stackHealthy && (!status.composeInstalled || !status.envInstalled) {
                self.openSelfHostSetup(focusUpdate: false, focusAdminRecovery: false)
            }
        }
    }

    private func openSelfHostSetup(focusUpdate: Bool, focusAdminRecovery: Bool = false) {
        if setupWindowController == nil {
            setupWindowController = SelfHostSetupWindowController { [weak self] target in
                self?.openServerTarget(target)
            }
        }
        setupWindowController?.show(focusUpdate: focusUpdate, focusAdminRecovery: focusAdminRecovery)
    }

    private func originString(for url: URL?) -> String? {
        guard let url = url, let scheme = url.scheme, let host = url.host else { return nil }
        return url.port.map { "\(scheme)://\(host):\($0)" } ?? "\(scheme)://\(host)"
    }

    private func openServerTarget(_ target: SelfHostManager.LaunchTarget) {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        guard let session = target.session else {
            webView.load(URLRequest(url: target.url))
            return
        }
        if let token = session.accessToken, !token.isEmpty {
            pendingBootstrapAccessToken = (origin: session.origin, token: token)
        }
        let store = webView.configuration.websiteDataStore.httpCookieStore
        let group = DispatchGroup()
        for cookie in session.cookies {
            group.enter()
            store.setCookie(cookie) { group.leave() }
        }
        group.notify(queue: .main) { [weak self] in
            guard let self = self else { return }
            let loadTarget: () -> Void = {
                _ = self.webView.load(URLRequest(url: target.url))
            }
            if let token = session.accessToken, !token.isEmpty,
               self.originString(for: self.webView.url)?.lowercased() == session.origin.lowercased(),
               let tokenData = try? JSONSerialization.data(withJSONObject: [token]),
               let tokenArr = String(data: tokenData, encoding: .utf8) {
                let js = "try { localStorage.setItem('accessToken', (\(tokenArr))[0]); } catch (_) {}"
                self.webView.evaluateJavaScript(js) { _, _ in
                    loadTarget()
                }
            } else {
                loadTarget()
            }
        }
    }

    private func injectPendingBootstrapTokenIfNeeded(for url: URL?) {
        guard let pending = pendingBootstrapAccessToken,
              let currentOrigin = originString(for: url) else { return }
        guard currentOrigin.lowercased() == pending.origin.lowercased() else { return }
        pendingBootstrapAccessToken = nil
        if let tokenData = try? JSONSerialization.data(withJSONObject: [pending.token]),
           let tokenArr = String(data: tokenData, encoding: .utf8) {
            let js = """
            (() => {
              try {
                const next = (\(tokenArr))[0];
                const prev = localStorage.getItem('accessToken');
                if (prev !== next) {
                  localStorage.setItem('accessToken', next);
                  return Boolean(prev);
                }
              } catch (_) {}
              return false;
            })()
            """
            webView.evaluateJavaScript(js) { [weak self] result, _ in
                if (result as? Bool) == true {
                    self?.webView.reload()
                }
            }
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain,
           nsErr.code == NSURLErrorCannotConnectToHost || nsErr.code == NSURLErrorTimedOut,
           DigbyServerConfig.shared.isLoopbackOrigin {
            openSelfHostSetup(focusUpdate: false)
        }
    }

    // Ticket ce014662: reflect off-Digby host in window title (e.g. OAuth flows).
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        defer { injectPendingBootstrapTokenIfNeeded(for: webView.url) }
        guard let host = webView.url?.host, !host.isEmpty else { window.title = "Digby"; return }
        let isDigby = DigbyServerConfig.shared.isAppHost(host)
        window.title = isDigby ? "Digby" : "Digby — \(host)"
        if isDigby {
            refreshCachedAccessToken()
            scheduleSidebarBrowserStateDispatch()
            DesktopLiveTransport.shared.start()
            DesktopLiveTransport.shared.reconnectIfNeeded()
        }
    }

    private func evaluateJSOnMain(_ js: String) {
        if Thread.isMainThread {
            webView?.evaluateJavaScript(js, completionHandler: nil)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.webView?.evaluateJavaScript(js, completionHandler: nil)
            }
        }
    }

    private func refreshCachedAccessToken() {
        let run = { [weak self] in
            guard let self = self, let wv = self.webView else { return }
            guard let host = wv.url?.host, DigbyServerConfig.shared.isAppHost(host) else {
                self.cachedAccessToken = nil
                return
            }
            wv.evaluateJavaScript("localStorage.getItem('accessToken')") { [weak self] val, _ in
                if let tok = val as? String, !tok.isEmpty {
                    self?.cachedAccessToken = tok
                }
            }
        }
        if Thread.isMainThread { run() } else { DispatchQueue.main.async(execute: run) }
    }

    /// Always runs WKWebView.evaluateJavaScript and state mutations strictly on
    /// the main thread — WebKit crashes (EXC_BAD_ACCESS / SIGABRT) if invoked
    /// from background URLSession/DispatchQueue worker threads.
    private func fetchAccessToken(completion: @escaping (String?) -> Void) {
        let runOnMain = { [weak self] in
            guard let self = self else {
                completion(nil)
                return
            }
            guard let wv = self.webView else {
                completion(self.cachedAccessToken)
                return
            }
            // Refuse to read localStorage JWT while WebView is navigated to a non-active host
            // (prevents cross-server JWT leakage during Change Server… transitions).
            guard let host = wv.url?.host, DigbyServerConfig.shared.isAppHost(host) else {
                completion(nil)
                return
            }
            var resolved = false
            let finish: (String?) -> Void = { tok in
                guard !resolved else { return }
                resolved = true
                completion(tok)
            }
            // Guard against background WKWebView suspension stalling the callback.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                finish(self?.cachedAccessToken)
            }
            wv.evaluateJavaScript("localStorage.getItem('accessToken')") { [weak self] val, _ in
                if let tok = val as? String, !tok.isEmpty {
                    self?.cachedAccessToken = tok
                    finish(tok)
                } else {
                    finish(self?.cachedAccessToken)
                }
            }
        }
        if Thread.isMainThread {
            runOnMain()
        } else {
            DispatchQueue.main.async(execute: runOnMain)
        }
    }

    /// Refresh an expired Bearer JWT via `/api/auth/refresh` inside the main Digby
    /// WKWebView (using its HttpOnly refresh cookie) so persistent WebSockets and
    /// cloud hands-free ASR seamlessly survive past the 15-minute access-token TTL.
    private func refreshAccessToken(completion: @escaping (String?) -> Void) {
        let runOnMain = { [weak self] in
            guard let self = self, let wv = self.webView,
                  let host = wv.url?.host, DigbyServerConfig.shared.isAppHost(host) else {
                completion(nil)
                return
            }
            var resolved = false
            let finish: (String?) -> Void = { tok in
                guard !resolved else { return }
                resolved = true
                completion(tok)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
                finish(self?.cachedAccessToken)
            }
            let js = """
            fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' })
              .then(r => r.ok ? r.json() : null)
              .then(j => {
                const tok = (j && j.data && j.data.accessToken) || (j && j.accessToken) || '';
                if (tok) { try { localStorage.setItem('accessToken', tok); } catch (_) {} }
                return tok;
              })
              .catch(() => '');
            """
            wv.evaluateJavaScript(js) { [weak self] _, _ in
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { [weak self] in
                    guard let self = self else { finish(nil); return }
                    self.webView?.evaluateJavaScript("localStorage.getItem('accessToken') || ''") { [weak self] val, _ in
                        if let tok = val as? String, !tok.isEmpty {
                            self?.cachedAccessToken = tok
                            finish(tok)
                        } else {
                            finish(self?.cachedAccessToken)
                        }
                    }
                }
            }
        }
        if Thread.isMainThread { runOnMain() } else { DispatchQueue.main.async(execute: runOnMain) }
    }

    // Navigation policy on the MAIN Digby webView:
    //   1. Downloads → native in-app download
    //   2. Google OAuth flows → native ASWebAuthenticationSession (G03, safe fallback if unavailable)
    //   3. Clicked external links → native Safari/WebKit Sidebar Browser
    //      (so clicking a link never takes over the Digby app and never uses an iframe)
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url

        if navigationAction.shouldPerformDownload {
            decisionHandler(.download); return
        }
        if let url = url, downloadExtensions.contains(url.pathExtension.lowercased()) {
            decisionHandler(.download); return
        }
        if let url = url,
           !hasQueryFlag(url, name: "native_fallback"),
           (isDigbyGoogleOAuthStartURL(url) || isGoogleAccountsOAuthURL(url)) {
            if startNativeOAuth(url: url, callbackScheme: "digby") {
                decisionHandler(.cancel); return
            }
        }
        // 3. External links the user clicked → native split-sidebar browser
        // Routed strictly on host (never widened by URL path patterns) so third-party
        // pages never load inside the main shell that hosts the privileged JS bridge.
        if let url = url, let host = url.host,
           navigationAction.navigationType == .linkActivated {
            if !keepInApp(host) || !DigbyServerConfig.shared.isAppHost(host) {
                openInSidebarBrowser(url)
                decisionHandler(.cancel); return
            }
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download); return
        }
        decisionHandler(.allow)
    }

    // MARK: - Native download handling (WKDownloadDelegate)

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction,
                 didBecome download: WKDownload) {
        download.delegate = self
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse,
                 didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let fm = FileManager.default
        let downloads = (try? fm.url(for: .downloadsDirectory, in: .userDomainMask,
                                     appropriateFor: nil, create: true))
            ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Downloads")
        let name = suggestedFilename.isEmpty ? (download.originalRequest?.url?.lastPathComponent ?? "DigbyDownload")
                                             : suggestedFilename
        var dest = downloads.appendingPathComponent(name)
        let ext = dest.pathExtension
        let base = dest.deletingPathExtension().lastPathComponent
        var i = 1
        while fm.fileExists(atPath: dest.path) {
            let candidate = ext.isEmpty ? "\(base) (\(i))" : "\(base) (\(i)).\(ext)"
            dest = downloads.appendingPathComponent(candidate); i += 1
        }
        pendingDownloadDest = dest
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = pendingDownloadDest else { return }
        pendingDownloadDest = nil
        NSWorkspace.shared.activateFileViewerSelecting([url])
        NSWorkspace.shared.open(url)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        pendingDownloadDest = nil
        DispatchQueue.main.async {
            let a = NSAlert()
            a.messageText = "Download failed"
            a.informativeText = error.localizedDescription
            a.runModal()
        }
    }

    // MARK: - JS → Native Bridge (window.webkit.messageHandlers.digby)

    func userContentController(_ controller: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.name == "digby",
              message.webView === webView,
              message.frameInfo.isMainFrame,
              DigbyServerConfig.shared.isAppHost(message.frameInfo.securityOrigin.host),
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else { return }
        switch type {
        case "setupIMessage":
            let code = (body["pairingCode"] as? String) ?? ""
            let apiBase = (body["apiBase"] as? String) ?? DigbyServerConfig.shared.apiBaseString
            setupIMessageAgent(pairingCode: code, apiBase: apiBase)
        case "disconnectIMessage":
            disconnectIMessageAgent()
        case "openSelfHostManager":
            DispatchQueue.main.async { [weak self] in
                self?.openSelfHostSetup(focusUpdate: true)
            }
        case "doctor":
            // todo 48c8797b: the bundled agent's own `doctor` CLI does the work —
            // `--json` prints its permission report (imessage-agent/src/doctor.ts)
            // and `--open <pane>` runs its never-silent pane fallback chain. The
            // app only runs it and hands the output back; it never evaluates or
            // grants a permission itself.
            handleDoctorBridge(body)
        case "voice":
            voice.handleBridgeEvent(body)
        case "liveOverlay":
            let action = ((body["action"] as? String) ?? "toggle").lowercased()
            let ghost = (body["ghost"] as? Bool) == true || (voice?.activeGhostMode ?? false)
            switch action {
            case "start":
                if !DigbyLiveHUD.shared.isVisible {
                    startDigbyLiveOverlay(ghost: ghost)
                } else if !(voice?.isLiveOverlayVoiceActive ?? false) {
                    voice?.startLiveOverlayVoice(ghost: ghost)
                }
            case "stop":
                stopDigbyLiveOverlay()
            case "status":
                let voiceLive = voice?.isLiveOverlayVoiceActive ?? false
                dispatchLiveOverlayState(
                    active: DigbyLiveHUD.shared.isVisible,
                    phase: DesktopLiveTransport.shared.isLiveTurnActive ? "thinking" : (voiceLive ? "listening" : "off")
                )
            default:
                toggleDigbyLiveHUD()
            }
        case "browser":
            let action = (body["action"] as? String) ?? "open"
            switch action {
            case "open":
                if let raw = (body["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !raw.isEmpty {
                    let normalized = raw.contains("://") ? raw : "https://\(raw)"
                    if let u = URL(string: normalized),
                       let scheme = u.scheme?.lowercased(),
                       scheme == "http" || scheme == "https" {
                        let preferNewTab = (body["newTab"] as? Bool) == true
                        let replaceActive = (body["replace"] as? Bool) == true
                        openInSidebarBrowser(u, preferNewTab: preferNewTab, replaceActive: replaceActive)
                    }
                } else {
                    ensureSidebarBrowserVisible()
                    if sidebarBrowser.currentURL == nil {
                        sidebarBrowser.focusAddressBar()
                    }
                }
            case "close":
                closeSidebarBrowser()
            case "toggle":
                toggleSidebarBrowser()
            case "newTab":
                ensureSidebarBrowserVisible()
                var targetUrl: URL? = nil
                if let raw = (body["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !raw.isEmpty {
                    let normalized = raw.contains("://") ? raw : "https://\(raw)"
                    if let u = URL(string: normalized),
                       let scheme = u.scheme?.lowercased(),
                       scheme == "http" || scheme == "https" {
                        targetUrl = u
                    }
                }
                _ = sidebarBrowser.newTab(url: targetUrl, activate: true, focusBar: targetUrl == nil)
            case "switchTab":
                ensureSidebarBrowserVisible()
                if let tabId = body["tabId"] as? String, !tabId.isEmpty {
                    _ = sidebarBrowser.selectTab(id: tabId)
                } else if let idx = (body["tabIndex"] as? NSNumber)?.intValue {
                    _ = sidebarBrowser.selectTab(at: idx)
                }
            case "closeTab":
                let allowClose = (body["allowCloseSidebar"] as? Bool) ?? false
                if let tabId = body["tabId"] as? String, !tabId.isEmpty {
                    _ = sidebarBrowser.closeTab(id: tabId, allowCloseSidebar: allowClose)
                } else if let idx = (body["tabIndex"] as? NSNumber)?.intValue {
                    _ = sidebarBrowser.closeTab(at: idx, allowCloseSidebar: allowClose)
                } else {
                    sidebarBrowser.closeActiveTab(allowCloseSidebar: allowClose)
                }
            case "focusAddressBar":
                focusSidebarAddressBar()
            case "getState":
                dispatchSidebarBrowserStateNow()
            case "openExternal":
                if let raw = body["url"] as? String,
                   let u = URL(string: raw),
                   let scheme = u.scheme?.lowercased(),
                   scheme == "http" || scheme == "https" {
                    NSWorkspace.shared.open(u)
                }
            default:
                break
            }
        case "browserAgent":
            if let cmdId = body["cmdId"] as? String,
               let action = body["action"] as? [String: Any] {
                handleSidebarBrowserAgent(cmdId: cmdId, action: action)
            }
        case "checkForUpdates":
            checkForUpdateManual()
        case "calendar":
            let ev = (body["event"] as? String) ?? "requestAccess"
            if ev == "requestAccess" {
                CalendarBridge.shared.requestFullAccess(openSettingsIfDenied: true) { [weak self] granted, tier in
                    self?.updateCalendarStatusMenuItem()
                    let js = "window.dispatchEvent(new CustomEvent('digby:calendar-permission', { detail: { granted: \(granted ? "true" : "false"), tier: \(tier) } }));"
                    self?.webView.evaluateJavaScript(js, completionHandler: nil)
                }
            } else if ev == "status" {
                let tier = CalendarBridge.authorizationTier()
                let granted = CalendarBridge.isFullAccessGranted
                let js = "window.dispatchEvent(new CustomEvent('digby:calendar-permission', { detail: { granted: \(granted ? "true" : "false"), tier: \(tier) } }));"
                webView.evaluateJavaScript(js, completionHandler: nil)
            }
        case "startOAuth":
            let rawUrl = (body["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let callbackScheme = body["callbackScheme"] as? String
            let resolvedURL: URL? = rawUrl.hasPrefix("/")
                ? URL(string: rawUrl, relativeTo: resolveOriginBaseURL())?.absoluteURL
                : URL(string: rawUrl)
            if let u = resolvedURL {
                if !startNativeOAuth(url: u, callbackScheme: callbackScheme) {
                    dispatchOAuthResultEvent(["ok": false, "fallback": true])
                    let fallback = withQueryItem(u, name: "native_fallback", value: "1")
                    webView.load(URLRequest(url: fallback))
                }
            }
        case "startTeachDemo":
            handleStartTeachDemo(body)
        case "stopTeachDemo":
            handleStopTeachDemo()
        case "startCrossAppTeach":
            let ok = CrossAppTeachRecorder.shared.start()
            let js = "window.dispatchEvent(new CustomEvent('digby:cross-app-teach', { detail: { recording: \(ok ? "true" : "false") } }));"
            webView.evaluateJavaScript(js, completionHandler: nil)
        case "stopCrossAppTeach":
            let res = CrossAppTeachRecorder.shared.stop()
            let payload: [String: Any] = [
                "recording": false,
                "steps": res.steps.map { $0.toJSON() },
                "workflow": res.workflow.map { $0.toJSON() },
            ]
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let json = String(data: data, encoding: .utf8) {
                let js = "window.dispatchEvent(new CustomEvent('digby:cross-app-teach', { detail: \(json) }));"
                webView.evaluateJavaScript(js, completionHandler: nil)
            }
        case "startLocalMCP":
            let reqHost = (body["host"] as? String) ?? "127.0.0.1"
            let reqPort = UInt16(max(0, min(65535, (body["port"] as? Int) ?? 0)))
            let started = LocalMCPServer.shared.start(host: reqHost, port: reqPort)
            var detail: [String: Any] = ["ok": started.ok, "port": Int(started.port)]
            if let tok = started.token { detail["token"] = tok }
            if let err = started.error { detail["error"] = err }
            if let data = try? JSONSerialization.data(withJSONObject: detail),
               let json = String(data: data, encoding: .utf8) {
                let js = "window.dispatchEvent(new CustomEvent('digby:local-mcp', { detail: \(json) }));"
                webView.evaluateJavaScript(js, completionHandler: nil)
            }
        case "stopLocalMCP":
            LocalMCPServer.shared.stop()
            let js = "window.dispatchEvent(new CustomEvent('digby:local-mcp', { detail: { ok: true, running: false } }));"
            webView.evaluateJavaScript(js, completionHandler: nil)
        case "startLocalMeetingCapture":
            handleStartLocalMeetingCapture(body)
        case "stopLocalMeetingCapture":
            handleStopLocalMeetingCapture()
        case "permissions":
            handlePermissionsBridge(body)
        default:
            break
        }
    }

    private func handlePermissionsBridge(_ body: [String: Any]) {
        let action = (body["action"] as? String) ?? "status"
        let target = ((body["permission"] as? String) ?? "").lowercased()
        if action == "request" {
            if target == "accessibility" {
                PermissionHelper.shared.request(.accessibility)
            } else if target == "screenrecording" || target == "screen_recording" || target == "screen" {
                PermissionHelper.shared.request(.screenRecording)
            }
        }
        let ax = PermissionHelper.isGranted(.accessibility)
        let sr = PermissionHelper.isGranted(.screenRecording)
        let js = "window.dispatchEvent(new CustomEvent('digby:permissions-status', { detail: { accessibility: \(ax ? "true" : "false"), screenRecording: \(sr ? "true" : "false") } }));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    @available(macOS 13.0, *)
    private func ensureLocalMeetingCaptureController() -> LocalMeetingCaptureController {
        if let existing = localMeetingCaptureStorage as? LocalMeetingCaptureController {
            return existing
        }
        let controller = LocalMeetingCaptureController(webView: webView)
        controller.authTokenProvider = { [weak self] completion in
            self?.fetchAccessToken(completion: completion)
        }
        controller.onStatusChange = { [weak self] status in
            DispatchQueue.main.async {
                self?.voiceStatusItem.title = "Status: \(status)"
                self?.statusBarStateItem.title = "Status: \(status)"
                self?.updateLocalMeetingMenuItems()
            }
        }
        localMeetingCaptureStorage = controller
        return controller
    }

    private func isLocalMeetingCapturing() -> Bool {
        if #available(macOS 13.0, *),
           let controller = localMeetingCaptureStorage as? LocalMeetingCaptureController {
            return controller.isCapturing
        }
        return false
    }

    @objc private func toggleLocalMeetingCapture() {
        if isLocalMeetingCapturing() {
            handleStopLocalMeetingCapture()
        } else {
            handleStartLocalMeetingCapture([:])
        }
        updateLocalMeetingMenuItems()
    }

    private func updateLocalMeetingMenuItems() {
        let update = { [weak self] in
            guard let self = self else { return }
            let active = self.isLocalMeetingCapturing()
            let title = active ? "Stop Local Meeting Recording" : "Record Meeting Locally (No Bot)"
            self.localMeetingMenuItem.title = title
            self.statusBarMeetingItem.title = title
            if active && self.voice.state == .idle {
                self.updateStatusBarIconForLocalMeeting(active: true)
            } else if !active {
                self.updateStatusBarIcon(for: self.voice.state)
            }
        }
        if Thread.isMainThread { update() } else { DispatchQueue.main.async(execute: update) }
    }

    private func updateStatusBarIconForLocalMeeting(active: Bool) {
        guard active, let button = statusItem?.button else { return }
        if let img = NSImage(systemSymbolName: "record.circle.fill", accessibilityDescription: "Recording Local Meeting") {
            img.isTemplate = false
            button.image = img
            button.contentTintColor = .systemRed
        } else {
            button.title = "●"
        }
        button.toolTip = "Digby — Recording local meeting (no bot)"
    }

    private func handleStartLocalMeetingCapture(_ body: [String: Any]) {
        guard #available(macOS 13.0, *) else {
            let js = "window.dispatchEvent(new CustomEvent('digby:local-meeting-state', { detail: { state: 'error', error: 'Local meeting audio capture requires macOS 13.0 or newer.' } }));"
            DispatchQueue.main.async { [weak self] in
                self?.webView.evaluateJavaScript(js, completionHandler: nil)
            }
            return
        }
        ensureLocalMeetingCaptureController().start(options: body)
    }

    private func handleStopLocalMeetingCapture() {
        guard #available(macOS 13.0, *),
              let controller = localMeetingCaptureStorage as? LocalMeetingCaptureController else {
            let js = "window.dispatchEvent(new CustomEvent('digby:local-meeting-state', { detail: { state: 'idle' } }));"
            DispatchQueue.main.async { [weak self] in
                self?.webView.evaluateJavaScript(js, completionHandler: nil)
            }
            return
        }
        controller.stop(completion: nil)
    }

    private func setupIMessageAgent(pairingCode: String, apiBase: String) {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        let selfManagedPlist = home + "/Library/LaunchAgents/com.digby.agent.plist"
        if fm.fileExists(atPath: selfManagedPlist) {
            let pairedConfig = home + "/.config/digby-agent/config.json"
            if fm.fileExists(atPath: pairedConfig) {
                showAlert(
                    "Digby's background agent is already installed",
                    "This Mac already runs the self-updating Digby agent, so there's nothing to set up here — it connects on its own. If Digby still shows this Mac offline, the agent is most likely paired to a different Digby account. Fix it on the iMessage card (Account → Integrations): open Connect your Mac and paste the one-line command it shows into Terminal — that card also tells you how to clear the old pairing first. Removing ~/Library/LaunchAgents/com.digby.agent.plist, quitting Digby and using this button again is the other way."
                )
            } else {
                showAlert(
                    "A self-managed Digby agent is installed but not paired",
                    "This Mac already has the self-updating Digby agent, but it has never been paired. Use the one-line command shown on the iMessage card (Account → Integrations → Connect your Mac → the command under the setup button) — it pairs the existing agent. Paste it into Terminal on this Mac."
                )
            }
            return
        }
        let dir = Bundle.main.bundlePath + "/Contents/Resources/imessage-agent"
        let nodeBin = dir + "/DigbyHelper"
        let indexJs = dir + "/dist/index.js"
        guard fm.fileExists(atPath: nodeBin), fm.fileExists(atPath: indexJs) else {
            showAlert("Couldn't find the bundled iMessage helper",
                      "Please update Digby to the latest version, then try again.")
            return
        }
        let laDir = home + "/Library/LaunchAgents"
        let logDir = home + "/Library/Logs/digby-agent"
        let label = "ai.digby.imessage-agent"
        let plistPath = "\(laDir)/\(label).plist"
        try? fm.createDirectory(atPath: laDir, withIntermediateDirectories: true)
        try? fm.createDirectory(atPath: logDir, withIntermediateDirectories: true)

        func esc(_ s: String) -> String {
            s.replacingOccurrences(of: "&", with: "&amp;")
             .replacingOccurrences(of: "<", with: "&lt;")
             .replacingOccurrences(of: ">", with: "&gt;")
        }
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
          <key>Label</key><string>\(label)</string>
          <key>ProgramArguments</key>
          <array>
            <string>\(esc(nodeBin))</string>
            <string>\(esc(indexJs))</string>
            <string>run</string>
          </array>
          <key>EnvironmentVariables</key>
          <dict>
            <key>DIGBY_PAIR_CODE</key><string>\(esc(pairingCode))</string>
            <key>DIGBY_API_URL</key><string>\(esc(apiBase))</string>
          </dict>
          <key>RunAtLoad</key><true/>
          <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
          <key>ThrottleInterval</key><integer>10</integer>
          <key>ProcessType</key><string>Background</string>
          <key>StandardOutPath</key><string>\(esc(logDir))/digby-agent.log</string>
          <key>StandardErrorPath</key><string>\(esc(logDir))/digby-agent.err.log</string>
        </dict>
        </plist>
        """
        do {
            try plist.write(toFile: plistPath, atomically: true, encoding: .utf8)
        } catch {
            showAlert("Couldn't write the helper configuration", error.localizedDescription)
            return
        }
        let uid = getuid()
        _ = runLaunchctl(["bootout", "gui/\(uid)", plistPath])
        if !runLaunchctl(["bootstrap", "gui/\(uid)", plistPath]) {
            _ = runLaunchctl(["load", plistPath])
        }
    }

    private func disconnectIMessageAgent() {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let plistPath = "\(home)/Library/LaunchAgents/ai.digby.imessage-agent.plist"
        _ = runLaunchctl(["bootout", "gui/\(getuid())", plistPath])
        try? FileManager.default.removeItem(atPath: plistPath)
    }

    // MARK: - Doctor bridge (todo 48c8797b)

    /// Pane ids are the lowercase kebab keys of the report's own `permissions`
    /// object (`accessibility`, `full-disk-access`, …). Anything else is refused
    /// here, so no flag-shaped string ever reaches the CLI.
    private func isDoctorPaneId(_ pane: String) -> Bool {
        !pane.isEmpty && pane.count <= 40
            && pane.range(of: "^[a-z]+(-[a-z]+)*$", options: .regularExpression) != nil
    }

    /// Runs the bundled agent's `doctor` command — the same binary pair
    /// setupIMessageAgent launches — and replies on the main queue with
    /// (exit code 0, stdout + stderr).
    private func runBundledDoctor(args: [String], completion: @escaping (Bool, String) -> Void) {
        let dir = Bundle.main.bundlePath + "/Contents/Resources/imessage-agent"
        let nodeBin = dir + "/DigbyHelper"
        let indexJs = dir + "/dist/index.js"
        guard FileManager.default.fileExists(atPath: nodeBin),
              FileManager.default.fileExists(atPath: indexJs) else {
            DispatchQueue.main.async {
                completion(false, "The bundled Digby agent is missing from this copy of the app.")
            }
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: nodeBin)
            p.arguments = [indexJs, "doctor"] + args
            let out = Pipe()
            let errOut = Pipe()
            p.standardOutput = out
            p.standardError = errOut
            // Pipe bytes arrive on arbitrary queues; one serial queue owns the buffers.
            let collect = DispatchQueue(label: "ai.digby.doctor-output")
            var outData = Data()
            var errData = Data()
            out.fileHandleForReading.readabilityHandler = { h in
                let d = h.availableData
                if !d.isEmpty { collect.sync { outData.append(d) } }
            }
            errOut.fileHandleForReading.readabilityHandler = { h in
                let d = h.availableData
                if !d.isEmpty { collect.sync { errData.append(d) } }
            }
            // Set before run(): a process that exits at once must still reach
            // its handler.
            p.terminationHandler = { proc in
                out.fileHandleForReading.readabilityHandler = nil
                errOut.fileHandleForReading.readabilityHandler = nil
                let restOut = out.fileHandleForReading.readDataToEndOfFile()
                let restErr = errOut.fileHandleForReading.readDataToEndOfFile()
                collect.sync {
                    outData.append(restOut)
                    errData.append(restErr)
                    let text = (String(data: outData, encoding: .utf8) ?? "")
                        + (String(data: errData, encoding: .utf8) ?? "")
                    let ok = proc.terminationStatus == 0
                    DispatchQueue.main.async { completion(ok, text) }
                }
            }
            do {
                try p.run()
            } catch {
                out.fileHandleForReading.readabilityHandler = nil
                errOut.fileHandleForReading.readabilityHandler = nil
                DispatchQueue.main.async {
                    completion(false, "Could not start the permission check: \(error.localizedDescription)")
                }
                return
            }
            // The CLI answers in a few seconds; never leave the card waiting.
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 30) {
                if p.isRunning { p.terminate() }
            }
        }
    }

    /// Posts one native → web event to the page (the dispatchOAuthResultEvent
    /// idiom): the detail is JSON, so the page reads it as an object.
    private func dispatchWebEvent(_ name: String, detail: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.dispatchEvent(new CustomEvent('\(name)', { detail: \(json) }));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    /// `doctor --json` prints one JSON object. Anything else on stdout must not
    /// break the read, so the outermost braces are extracted. Nil when no
    /// object parses.
    private static func firstJsonObject(in text: String) -> [String: Any]? {
        guard let start = text.firstIndex(of: "{"),
              let end = text.lastIndex(of: "}"), start < end,
              let data = String(text[start...end]).data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data),
              let dict = obj as? [String: Any] else { return nil }
        return dict
    }

    private func handleDoctorBridge(_ body: [String: Any]) {
        let event = (body["event"] as? String) ?? "status"
        if event == "revealHelper" {
            // The installer's own move (install.sh: `open -R "$DIGBY_AGENT_BIN"`)
            // for the one step where the person must add the helper file itself.
            // The file revealed is the one the report names (`binary.path` — the
            // running agent's own executable), and only at one of the two places
            // the helper really lives. A self-managed install runs "DigbyAgent"
            // from Application Support; revealing the bundled "DigbyHelper"
            // there would send the person to the wrong binary.
            let asked = (body["path"] as? String) ?? ""
            let bundled = Bundle.main.bundlePath + "/Contents/Resources/imessage-agent/DigbyHelper"
            let installed = NSHomeDirectory() + "/Library/Application Support/Digby/bin/DigbyAgent"
            let target: String
            if asked == bundled {
                target = bundled
            } else if asked == installed {
                target = installed
            } else {
                dispatchWebEvent("digby:doctor-reveal",
                                 detail: ["ok": false,
                                          "error": "That is not a helper file this app can show in Finder."])
                return
            }
            // The same name as the report's binary.tccName is required to exist:
            // what Finder selects is the file the person was told to add.
            guard FileManager.default.fileExists(atPath: target) else {
                dispatchWebEvent("digby:doctor-reveal",
                                 detail: ["ok": false,
                                          "error": "The helper file is not where the report says it is."])
                return
            }
            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: target)])
            dispatchWebEvent("digby:doctor-reveal", detail: ["ok": true])
            return
        }
        guard !doctorRunInFlight else {
            dispatchWebEvent(event == "openPane" ? "digby:doctor-pane" : "digby:doctor-report",
                             detail: ["ok": false,
                                      "error": "A permission check is already running — wait for it to finish.",
                                      "detail": "A permission check is already running — wait for it to finish."])
            return
        }
        doctorRunInFlight = true
        // Cleared when this run replies — on the pane branch and on the report
        // branch alike, including the refused-pane path below.
        if event == "openPane" {
            let pane = (body["pane"] as? String) ?? ""
            guard isDoctorPaneId(pane) else {
                doctorRunInFlight = false
                dispatchWebEvent("digby:doctor-pane",
                                 detail: ["ok": false, "pane": pane,
                                          "detail": "Not a permission pane this app can open."])
                return
            }
            runBundledDoctor(args: ["--open", pane]) { [weak self] ok, output in
                let lastLine = output.split(separator: "\n").map(String.init).last ?? ""
                self?.doctorRunInFlight = false
                self?.dispatchWebEvent("digby:doctor-pane",
                                       detail: ["ok": ok, "pane": pane, "detail": String(lastLine.prefix(200))])
            }
            return
        }
        runBundledDoctor(args: ["--json"]) { [weak self] ok, output in
            guard let self = self else { return }
            self.doctorRunInFlight = false
            var detail: [String: Any] = [
                "ok": false,
                "error": "The permission check did not finish. Try again.",
            ]
            if ok, let report = Self.firstJsonObject(in: output) {
                detail = ["ok": true, "report": report]
            }
            self.dispatchWebEvent("digby:doctor-report", detail: detail)
        }
    }

    @discardableResult
    private func runLaunchctl(_ args: [String]) -> Bool {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = args
        do { try p.run(); p.waitUntilExit(); return p.terminationStatus == 0 }
        catch { return false }
    }

    private func showAlert(_ title: String, _ info: String) {
        DispatchQueue.main.async {
            let a = NSAlert(); a.messageText = title; a.informativeText = info; a.runModal()
        }
    }

    // window.open / target=_blank on the main Digby web view:
    // Ticket ce014662 + Sidebar Browser upgrade: a programmatic webView.load()
    // arrives at decidePolicyFor with navigationType .other (bypassing
    // .linkActivated), so target="_blank" external links MUST be intercepted
    // here! Route external links to the native Safari/WebKit Sidebar Browser
    // (never replacing the Digby app); OAuth popups (isOAuthURL / keepInApp)
    // keep the in-place funnel so Google/GitHub sign-in completes cleanly.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.targetFrame == nil {
            if let url = navigationAction.request.url,
               !hasQueryFlag(url, name: "native_fallback"),
               (isDigbyGoogleOAuthStartURL(url) || isGoogleAccountsOAuthURL(url)) {
                if startNativeOAuth(url: url, callbackScheme: "digby") {
                    return nil
                }
            }
            if let url = navigationAction.request.url, let host = url.host, (!keepInApp(host) || !isOAuthURL(url)) {
                openInSidebarBrowser(url)
                return nil
            }
            webView.load(navigationAction.request)
        }
        return nil
    }

    // File-picker support (ticket 8a25754c)
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.resolvesAliases = true
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    // MARK: - Lightweight Self-Update Check (GitHub Releases / Self-Host)

    private func fetchGitHubDesktopRelease(completion: @escaping ((version: String, url: String)?) -> Void) {
        var req = URLRequest(url: SelfHostManager.releasesApiURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        req.setValue("Digby-macOS/\(appVersion())", forHTTPHeaderField: "User-Agent")
        URLSession.shared.dataTask(with: req) { ghData, _, _ in
            guard let ghData = ghData,
                  let json = try? JSONSerialization.jsonObject(with: ghData) as? [String: Any],
                  let rawTag = json["tag_name"] as? String else {
                completion(nil)
                return
            }
            let cleanVer = rawTag.hasPrefix("v") ? String(rawTag.dropFirst()) : rawTag
            let assets = (json["assets"] as? [[String: Any]]) ?? []
            let dmgAsset = assets.first { asset in
                let name = (asset["name"] as? String ?? "").lowercased()
                return name.hasSuffix(".dmg") && name.contains("digby")
            }
            if let url = dmgAsset?["browser_download_url"] as? String, !url.isEmpty {
                completion((version: cleanVer, url: url))
            } else {
                completion(nil)
            }
        }.resume()
    }

    private func fetchLatestDesktopRelease(completion: @escaping ((version: String, url: String)?) -> Void) {
        let isCustomSelfHost = DigbyServerConfig.shared.originString != DigbyServerConfig.defaultOriginString
        if isCustomSelfHost {
            fetchGitHubDesktopRelease { ghRelease in
                if let ghRelease = ghRelease {
                    completion(ghRelease)
                    return
                }
                URLSession.shared.dataTask(with: updateFeedURL) { data, _, _ in
                    if let data = data,
                       let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let latest = json["version"] as? String,
                       let dmg = json["url"] as? String,
                       let dmgURL = URL(string: dmg),
                       let dmgHost = dmgURL.host,
                       DigbyServerConfig.shared.isAppHost(dmgHost),
                       !latest.isEmpty {
                        completion((version: latest, url: dmg))
                    } else {
                        completion(nil)
                    }
                }.resume()
            }
            return
        }
        URLSession.shared.dataTask(with: updateFeedURL) { [weak self] data, _, _ in
            if let data = data,
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let latest = json["version"] as? String,
               let dmg = json["url"] as? String,
               !latest.isEmpty, !dmg.isEmpty {
                completion((version: latest, url: dmg))
                return
            }
            self?.fetchGitHubDesktopRelease(completion: completion)
        }.resume()
    }

    private func checkForUpdate() {
        let current = appVersion()
        fetchLatestDesktopRelease { [weak self] release in
            guard let self = self, let release = release,
                  self.isNewer(release.version, than: current) else { return }
            DispatchQueue.main.async { self.promptUpdate(latest: release.version, url: release.url) }
        }
    }

    @objc private func checkForUpdateManual() {
        let current = appVersion()
        fetchLatestDesktopRelease { [weak self] release in
            guard let self = self else { return }
            DispatchQueue.main.async {
                if let release = release, self.isNewer(release.version, than: current) {
                    self.promptUpdate(latest: release.version, url: release.url)
                } else {
                    let a = NSAlert(); a.messageText = "You're up to date"
                    a.informativeText = "Digby \(current) is the latest version."
                    a.runModal()
                }
            }
        }
    }

    private func isNewer(_ a: String, than b: String) -> Bool {
        let pa = a.split(separator: ".").map { Int($0) ?? 0 }
        let pb = b.split(separator: ".").map { Int($0) ?? 0 }
        for i in 0 ..< max(pa.count, pb.count) {
            let x = i < pa.count ? pa[i] : 0
            let y = i < pb.count ? pb[i] : 0
            if x != y { return x > y }
        }
        return false
    }

    private func promptUpdate(latest: String, url: String) {
        let alert = NSAlert()
        alert.messageText = "Update Available"
        alert.informativeText = "Digby \(latest) is available (you have \(appVersion())). Download the new version?"
        alert.addButton(withTitle: "Download")
        alert.addButton(withTitle: "Later")
        if alert.runModal() == .alertFirstButtonReturn, let u = URL(string: url) {
            webView.load(URLRequest(url: u))
        }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        updateAccessibilityStatusMenuItem()
        updateScreenRecordingStatusMenuItem()
        updateCalendarStatusMenuItem()
        updateLocalMeetingMenuItems()
        updateTeachDemoMenuItem()
    }

    // MARK: - Menu Bar Status Item (System-Wide Digby Voice)

    private func setupStatusBarItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem = item
        updateStatusBarIcon(for: .idle)

        let menu = NSMenu()
        menu.delegate = self

        let startStop = NSMenuItem(title: "Start / Stop Dictation", action: #selector(pushToTalkToggled), keyEquivalent: "")
        startStop.target = self
        menu.addItem(startStop)

        let toggleLiveHud = NSMenuItem(title: "Toggle Digby Live Overlay", action: #selector(toggleDigbyLiveHUD), keyEquivalent: "")
        toggleLiveHud.target = self
        menu.addItem(toggleLiveHud)

        statusBarMeetingItem.title = "Record Meeting Locally (No Bot)"
        statusBarMeetingItem.action = #selector(toggleLocalMeetingCapture)
        statusBarMeetingItem.target = self
        menu.addItem(statusBarMeetingItem)

        statusBarStateItem.isEnabled = false
        statusBarStateItem.title = "Status: \(voice.status)"
        menu.addItem(statusBarStateItem)

        menu.addItem(.separator())

        statusBarAxItem.action = #selector(grantAccessibilityAccess)
        statusBarAxItem.target = self
        updateAccessibilityStatusMenuItem()
        menu.addItem(statusBarAxItem)

        statusBarScreenItem.action = #selector(grantScreenRecordingAccess)
        statusBarScreenItem.target = self
        updateScreenRecordingStatusMenuItem()
        menu.addItem(statusBarScreenItem)

        statusBarCalItem.action = #selector(grantCalendarAccess)
        statusBarCalItem.target = self
        updateCalendarStatusMenuItem()
        menu.addItem(statusBarCalItem)

        menu.addItem(.separator())

        let showWin = NSMenuItem(title: "Open Digby", action: #selector(bringMainWindowToFront), keyEquivalent: "")
        showWin.target = self
        menu.addItem(showWin)

        let settings = NSMenuItem(title: "Dictation Settings…", action: #selector(openVoiceSettings), keyEquivalent: "")
        settings.target = self
        menu.addItem(settings)

        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit Digby", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")

        item.menu = menu
    }

    private func updateStatusBarIcon(for st: VoiceState) {
        guard let button = statusItem?.button else { return }
        let symbolName: String
        switch st {
        case .recording:
            symbolName = "mic.fill"
        case .transcribing, .rewriting:
            symbolName = "waveform.badge.magnifyingglass"
        case .idle, .awaitingReply:
            symbolName = "waveform"
        }
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: "Digby Voice")
            ?? NSImage(systemSymbolName: "waveform", accessibilityDescription: "Digby Voice") {
            img.isTemplate = (st != .recording)
            button.image = img
            button.contentTintColor = (st == .recording) ? .systemRed : nil
        } else {
            button.title = (st == .recording) ? "●" : "D"
        }
        button.toolTip = (st == .recording) ? "Digby Voice — Listening…" : "Digby Voice — Dictate or rewrite in any app"
    }

    private func updateAccessibilityStatusMenuItem() {
        if SystemDictation.isAccessibilityTrusted {
            statusBarAxItem.title = "Auto-Paste in All Apps: Enabled ✓"
            statusBarAxItem.isEnabled = false
        } else {
            statusBarAxItem.title = "Enable Auto-Paste in All Apps (Accessibility)…"
            statusBarAxItem.isEnabled = true
        }
    }

    @objc private func grantAccessibilityAccess() {
        PermissionHelper.shared.request(.accessibility)
    }

    private func updateScreenRecordingStatusMenuItem() {
        if PermissionHelper.isGranted(.screenRecording) {
            statusBarScreenItem.title = "Screen Recording: Enabled ✓"
            statusBarScreenItem.isEnabled = false
        } else {
            statusBarScreenItem.title = "Enable Screen Recording…"
            statusBarScreenItem.isEnabled = true
        }
    }

    @objc private func grantScreenRecordingAccess() {
        PermissionHelper.shared.request(.screenRecording)
    }

    private func updateCalendarStatusMenuItem() {
        let tier = CalendarBridge.authorizationTier()
        if tier == 3 || tier == 5 {
            statusBarCalItem.title = "Mac Calendars Access: Enabled ✓"
            statusBarCalItem.isEnabled = false
        } else if tier == 4 {
            statusBarCalItem.title = "Calendars: Upgrade to Full Access…"
            statusBarCalItem.isEnabled = true
        } else {
            statusBarCalItem.title = "Enable Mac Calendars Access…"
            statusBarCalItem.isEnabled = true
        }
    }

    @objc private func grantCalendarAccess() {
        NSApp.activate(ignoringOtherApps: true)
        CalendarBridge.shared.requestFullAccess(openSettingsIfDenied: true) { [weak self] _, _ in
            self?.updateCalendarStatusMenuItem()
        }
    }

    @objc private func bringMainWindowToFront() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func handleLiveOverlaySpeechUtterance(_ rawText: String) {
        let now = ProcessInfo.processInfo.systemUptime
        let turnRunning = DesktopLiveTransport.shared.isLiveTurnActive
        liveCoalesceWork?.cancel()
        liveCoalesceWork = nil

        switch liveCoalescer.ingest(rawText, at: now, turnRunning: turnRunning) {
        case .stop:
            stopActiveLiveTurn(reason: "Stopped")
        case .steer(let steering):
            DigbyLiveHUD.shared.show(phase: .working(title: "Steering…"))
            if !DesktopLiveTransport.shared.sendLiveSteer(text: steering) {
                routeLiveOverlayPrompt(steering)
            }
        case .holdFragment(let combined):
            // Briefly hold tiny incomplete clauses ("This.", "They said", "Hello?")
            // so the next phrase merges cleanly into one unified command instead of fragmenting!
            DigbyLiveHUD.shared.setInterimTranscript("\(combined)…")
            let work = DispatchWorkItem { [weak self] in
                guard let self = self, let flushed = self.liveCoalescer.takePending(), !flushed.isEmpty else { return }
                self.routeLiveOverlayPrompt(flushed)
            }
            liveCoalesceWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + liveCoalescer.coalesceWindowSeconds, execute: work)
        case .dispatch(let finalCommand):
            guard !finalCommand.isEmpty else { return }
            routeLiveOverlayPrompt(finalCommand)
        }
    }

    private func routeLiveOverlayPrompt(_ rawText: String) {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let trace = LatencyTrace(practice: false)
        let frontApp = NSWorkspace.shared.frontmostApplication
        let frontBundle = frontApp?.bundleIdentifier
        let hudMode = DigbyLiveHUD.shared.liveMode
        let defaultModeStr: String = {
            switch hudMode {
            case .guide: return "guide"
            case .background: return "background"
            case .drive: return "drive_background"
            }
        }()
        let intent = UnifiedIntentRouter.route(
            trimmed,
            frontmostBundleID: frontBundle,
            defaultMode: defaultModeStr
        )

        switch intent {
        case .stop:
            stopActiveLiveTurn(reason: "Stopped")
            DigbyLiveHUD.shared.show(phase: .paused(reason: "Stopped"))
            LatencyTraceRecorder.shared.record(trace.finish(interrupted: true))
            return
        case .restyleCaption(let colorName, let delta):
            let color: NSColor?
            switch colorName {
            case "red": color = .systemRed
            case "green": color = .systemGreen
            case "cyan", "blue": color = .systemCyan
            case "yellow": color = .systemYellow
            case "white": color = .white
            default: color = nil
            }
            DigbyLiveHUD.shared.restyleLatestReply(color: color, fontSizeDelta: CGFloat(delta))
            LatencyTraceRecorder.shared.record(trace.finish())
            return
        case .instantLocal:
            // Respect read-only Guide mode for mutating instant commands
            if hudMode != .guide {
                trace.enter(.perform)
                trace.dispatched()
                if InstantCommandRouter.shared.tryExecute(trimmed) {
                    trace.markInstantLocalHit()
                    trace.performed()
                    LatencyTraceRecorder.shared.record(trace.finish())
                    DigbyLiveHUD.shared.pushReplyCapsule(text: "Done: \(trimmed)")
                    return
                }
            }
        default:
            break
        }

        // If a Live turn is ALREADY in flight, steer it mid-execution instead of
        // queueing a second turn or creating a chat!
        if DesktopLiveTransport.shared.isLiveTurnActive {
            DigbyLiveHUD.shared.show(phase: .working(title: "Steering…"))
            _ = DesktopLiveTransport.shared.sendLiveSteer(text: trimmed)
            return
        }

        // Determine effective execution mode (explicit spoken intent can tighten to guide/background)
        let effectiveMode: String
        let effectivePrompt: String
        switch intent {
        case .guide(let q):
            effectiveMode = "guide"
            effectivePrompt = q
        case .backgroundAction(let task, _):
            effectiveMode = "background"
            effectivePrompt = task
        case .driveAction(let task):
            effectiveMode = (hudMode == .guide) ? "guide" : (hudMode == .background ? "background" : "drive")
            effectivePrompt = task
        case .chat(let prompt):
            effectiveMode = hudMode.rawValue
            effectivePrompt = prompt
        case .instantLocal, .restyleCaption, .stop:
            effectiveMode = hudMode.rawValue
            effectivePrompt = trimmed
        }

        // Sub-30 ms zero-LLM instant app open/switch for pure single-app commands
        // ("open Antigravity", "switch to Safari"), preserving Guide read-only safety!
        if effectiveMode != "guide",
           let actMode = DesktopActuator.ExecutionMode(rawValue: effectiveMode),
           let openedNote = InstantCommandRouter.shared.tryOpenSingleApp(effectivePrompt, mode: actMode) {
            trace.markInstantLocalHit()
            trace.performed()
            LatencyTraceRecorder.shared.record(trace.finish())
            DigbyLiveHUD.shared.pushReplyCapsule(text: openedNote)
            if DigbyLiveHUD.shared.speakRepliesEnabled {
                voice?.speakLiveOverlayReply(openedNote, ghost: voice?.activeGhostMode ?? false)
            }
            return
        }

        // Direct Standalone Digby Computer Use Engine over persistent WebSocket — ZERO chat creation!
        let runningApps = NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular }
            .compactMap { $0.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let workingTitle: String = {
            switch effectiveMode {
            case "guide": return "Guiding…"
            case "background": return "Background…"
            default: return "Working…"
            }
        }()
        DigbyLiveHUD.shared.setInterimTranscript("")
        DigbyLiveHUD.shared.show(phase: .working(title: workingTitle))
        DesktopLiveTransport.shared.start()
        _ = DesktopLiveTransport.shared.sendLiveTurn(
            text: effectivePrompt,
            mode: effectiveMode,
            runningApps: runningApps,
            frontmostApp: frontApp?.localizedName,
            speakReplies: DigbyLiveHUD.shared.speakRepliesEnabled,
            ghost: voice?.activeGhostMode ?? false
        )
    }

    private func installSystemWideDictationMonitor() {
        globalDictation.isRecordingProvider = { [weak self] in
            self?.voice.state == .recording
        }
        globalDictation.onToggle = { [weak self] in
            self?.voice.togglePushToTalk()
        }
        globalDictation.onHoldStart = { [weak self] in
            self?.voice.startHoldDictation()
        }
        globalDictation.onHoldFinish = { [weak self] in
            self?.voice.finishHoldDictation()
        }
        globalDictation.onCancel = { [weak self] in
            self?.voice.cancelActiveRecording()
        }
        globalDictation.onToggleLiveHUD = { [weak self] in
            self?.toggleDigbyLiveHUD()
        }
        VoiceSettingsStore.shared.onSettingsChanged = { [weak self] next in
            self?.globalDictation.reregisterLiveHotKey()
            if next.localMCPEnabled && !LocalMCPServer.shared.isRunning {
                _ = LocalMCPServer.shared.start(host: "127.0.0.1", port: 0)
            } else if !next.localMCPEnabled && LocalMCPServer.shared.isRunning {
                LocalMCPServer.shared.stop()
            }
        }
        globalDictation.start()
        if VoiceSettingsStore.shared.settings.localMCPEnabled {
            _ = LocalMCPServer.shared.start(host: "127.0.0.1", port: 0)
        }
    }

    // MARK: - Menu Bar

    private func buildMenu() {
        let mainMenu = NSMenu()

        let appItem = NSMenuItem(); mainMenu.addItem(appItem)
        let appMenu = NSMenu(); appItem.submenu = appMenu
        appMenu.delegate = self
        appMenu.addItem(withTitle: "About Digby", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        let settingsItem = NSMenuItem(title: "Settings…", action: #selector(openVoiceSettings), keyEquivalent: ",")
        settingsItem.target = self
        appMenu.addItem(settingsItem)
        let changeServerItem = NSMenuItem(title: "Change Server…", action: #selector(promptChangeServer), keyEquivalent: "")
        changeServerItem.target = self
        appMenu.addItem(changeServerItem)
        let checkUpdates = NSMenuItem(title: "Check for Updates…", action: #selector(checkForUpdateManual), keyEquivalent: "")
        checkUpdates.target = self
        appMenu.addItem(checkUpdates)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Digby", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit Digby", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let editItem = NSMenuItem(); mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "Edit"); editItem.submenu = editMenu
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        let serverItem = NSMenuItem(); mainMenu.addItem(serverItem)
        let serverMenu = NSMenu(title: "Server"); serverItem.submenu = serverMenu
        let manageLocal = NSMenuItem(title: "Local Server & Installer…", action: #selector(openSelfHostSetupAction), keyEquivalent: "l")
        manageLocal.keyEquivalentModifierMask = [.option, .command]
        manageLocal.target = self
        serverMenu.addItem(manageLocal)
        let updateLocal = NSMenuItem(title: "Update Local Digby Now…", action: #selector(updateLocalServerAction), keyEquivalent: "")
        updateLocal.target = self
        serverMenu.addItem(updateLocal)
        serverMenu.addItem(.separator())
        let startLocal = NSMenuItem(title: "Start Local Server", action: #selector(startLocalServerAction), keyEquivalent: "")
        startLocal.target = self
        serverMenu.addItem(startLocal)
        let restartLocal = NSMenuItem(title: "Restart Local Server", action: #selector(restartLocalServerAction), keyEquivalent: "")
        restartLocal.target = self
        serverMenu.addItem(restartLocal)
        let stopLocal = NSMenuItem(title: "Stop Local Server", action: #selector(stopLocalServerAction), keyEquivalent: "")
        stopLocal.target = self
        serverMenu.addItem(stopLocal)
        let openFolder = NSMenuItem(title: "Open Install Folder in Finder", action: #selector(openInstallFolderAction), keyEquivalent: "")
        openFolder.target = self
        serverMenu.addItem(openFolder)
        serverMenu.addItem(.separator())
        let changeServerMenu = NSMenuItem(title: "Change Server URL…", action: #selector(promptChangeServer), keyEquivalent: "")
        changeServerMenu.target = self
        serverMenu.addItem(changeServerMenu)
        let resetSettingsMenu = NSMenuItem(title: "Reset App Settings & Run Setup Wizard…", action: #selector(resetAppSettingsAction), keyEquivalent: "")
        resetSettingsMenu.target = self
        serverMenu.addItem(resetSettingsMenu)

        let voiceItem = NSMenuItem(); mainMenu.addItem(voiceItem)
        let voiceMenu = NSMenu(title: "Voice"); voiceItem.submenu = voiceMenu
        voiceMenu.delegate = self
        let ptt = NSMenuItem(title: "Start / Stop Dictation", action: #selector(pushToTalkToggled), keyEquivalent: " ")
        ptt.keyEquivalentModifierMask = [.shift, .command]
        ptt.target = self
        voiceMenu.addItem(ptt)
        localMeetingMenuItem.title = "Record Meeting Locally (No Bot)"
        localMeetingMenuItem.action = #selector(toggleLocalMeetingCapture)
        localMeetingMenuItem.target = self
        voiceMenu.addItem(localMeetingMenuItem)
        let speakToggle = NSMenuItem(title: "Speak Replies Automatically", action: #selector(speakRepliesToggled(_:)), keyEquivalent: "")
        speakToggle.target = self
        speakToggle.state = voice.speakReplies ? .on : .off
        voiceMenu.addItem(speakToggle)
        voiceMenu.addItem(.separator())
        let voiceSettingsItem = NSMenuItem(title: "Dictation Settings…", action: #selector(openVoiceSettings), keyEquivalent: "")
        voiceSettingsItem.target = self
        voiceMenu.addItem(voiceSettingsItem)
        voiceMenu.addItem(.separator())
        voiceStatusItem.isEnabled = false
        voiceStatusItem.title = "Status: \(voice.status)"
        voiceMenu.addItem(voiceStatusItem)

        let viewItem = NSMenuItem(); mainMenu.addItem(viewItem)
        let viewMenu = NSMenu(title: "View"); viewItem.submenu = viewMenu
        viewMenu.delegate = self
        let toggleBrowser = NSMenuItem(title: "Toggle Sidebar Browser", action: #selector(toggleSidebarBrowser), keyEquivalent: "B")
        toggleBrowser.keyEquivalentModifierMask = [.shift, .command]
        toggleBrowser.target = self
        viewMenu.addItem(toggleBrowser)
        let newTabItem = NSMenuItem(title: "New Browser Tab", action: #selector(newSidebarBrowserTab), keyEquivalent: "t")
        newTabItem.keyEquivalentModifierMask = [.option, .command]
        newTabItem.target = self
        viewMenu.addItem(newTabItem)
        let closeTabItem = NSMenuItem(title: "Close Browser Tab", action: #selector(closeSidebarBrowserTab), keyEquivalent: "w")
        closeTabItem.keyEquivalentModifierMask = [.option, .command]
        closeTabItem.target = self
        viewMenu.addItem(closeTabItem)
        let nextTabItem = NSMenuItem(title: "Next Browser Tab", action: #selector(nextSidebarBrowserTab), keyEquivalent: "]")
        nextTabItem.keyEquivalentModifierMask = [.control, .command]
        nextTabItem.target = self
        viewMenu.addItem(nextTabItem)
        let prevTabItem = NSMenuItem(title: "Previous Browser Tab", action: #selector(previousSidebarBrowserTab), keyEquivalent: "[")
        prevTabItem.keyEquivalentModifierMask = [.control, .command]
        prevTabItem.target = self
        viewMenu.addItem(prevTabItem)
        let focusUrlItem = NSMenuItem(title: "Focus Browser Address Bar", action: #selector(focusSidebarAddressBar), keyEquivalent: "L")
        focusUrlItem.keyEquivalentModifierMask = [.shift, .command]
        focusUrlItem.target = self
        viewMenu.addItem(focusUrlItem)
        viewMenu.addItem(.separator())
        teachDemoMenuItem.title = "Teach Digby (Watch Me Once)"
        teachDemoMenuItem.action = #selector(toggleTeachDemoFromMenu)
        teachDemoMenuItem.target = self
        viewMenu.addItem(teachDemoMenuItem)
        viewMenu.addItem(.separator())
        let reload = NSMenuItem(title: "Reload", action: #selector(reloadPage), keyEquivalent: "r"); reload.target = self
        viewMenu.addItem(reload)
        let home = NSMenuItem(title: "Home", action: #selector(goHome), keyEquivalent: "H"); home.target = self
        viewMenu.addItem(home)
        viewMenu.addItem(.separator())
        let back = NSMenuItem(title: "Back", action: #selector(goBack), keyEquivalent: "["); back.target = self
        viewMenu.addItem(back)
        let fwd = NSMenuItem(title: "Forward", action: #selector(goForward), keyEquivalent: "]"); fwd.target = self
        viewMenu.addItem(fwd)

        let winItem = NSMenuItem(); mainMenu.addItem(winItem)
        let winMenu = NSMenu(title: "Window"); winItem.submenu = winMenu
        winMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        NSApp.mainMenu = mainMenu
    }

    /// ⌃⇧Space ALIAS for Push to Talk (ticket 8b13ec2b) + Escape to cancel active recording.
    private func installCtrlShiftSpaceAlias() {
        ctrlShiftSpaceMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self = self else { return event }
            // Escape cancels an active voice dictation (Hex behavior).
            if event.keyCode == 53 && self.voice.state == .recording {
                self.optionLocked = false
                self.voice.cancelActiveRecording()
                return nil
            }
            guard event.window === self.window,
                  event.modifierFlags.contains(.control),
                  event.modifierFlags.contains(.shift),
                  !event.modifierFlags.contains(.command),
                  !event.modifierFlags.contains(.option),
                  event.keyCode == 49 else { return event }
            self.voice.togglePushToTalk()
            return nil
        }
    }

    /// Hold-to-Talk & Double-Tap Lock monitor for the Option (⌥) key while Digby is active.
    private func installModifierDictationMonitor() {
        flagsMonitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            guard let self = self else { return event }
            let settings = VoiceSettingsStore.shared.settings
            guard settings.shortcut.isModifierOnly else { return event }

            // Match keyCode: 58 = Left Option, 61 = Right Option.
            let matchesKey: Bool
            switch settings.shortcut {
            case .optionLeft:  matchesKey = (event.keyCode == 58)
            case .optionRight: matchesKey = (event.keyCode == 61)
            case .optionAny:   matchesKey = (event.keyCode == 58 || event.keyCode == 61)
            default:           matchesKey = false
            }
            guard matchesKey else { return event }

            let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let isOnlyOption = mods == .option

            if isOnlyOption && !self.optionHeld {
                self.optionHeld = true
                self.optionPressTime = Date()

                if settings.shortcutMode == .toggle {
                    self.voice.togglePushToTalk()
                } else {
                    // Hold mode with optional Hex-style double-tap lock
                    if self.optionLocked && self.voice.state == .recording {
                        self.optionLocked = false
                        self.voice.finishHoldDictation()
                    } else if settings.doubleTapLock,
                              let last = self.lastOptionTapTime,
                              Date().timeIntervalSince(last) < 0.35,
                              self.voice.state == .idle {
                        self.optionLocked = true
                        self.lastOptionTapTime = nil
                        self.voice.startHoldDictation()
                    } else if self.voice.state == .idle {
                        self.voice.startHoldDictation()
                    }
                }
            } else if !mods.contains(.option) && self.optionHeld {
                self.optionHeld = false
                let heldFor = self.optionPressTime.map { Date().timeIntervalSince($0) } ?? 0
                self.optionPressTime = nil

                if settings.shortcutMode == .hold && !self.optionLocked {
                    if heldFor < 0.28 {
                        // Brief tap — cancel short accidental tap and remember for double-tap lock
                        self.lastOptionTapTime = Date()
                        if self.voice.state == .recording {
                            self.voice.cancelActiveRecording()
                        }
                    } else if self.voice.state == .recording {
                        self.voice.finishHoldDictation()
                    }
                }
            }
            return event
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
