import Cocoa
import WebKit

// The app opens here. Hosts in `keepInApp` load INSIDE the window; anything else
// the user clicks opens in their default browser.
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

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler, NSWindowDelegate, NSSplitViewDelegate, NSMenuDelegate {
    private var window: NSWindow!
    private var splitView: NSSplitView!
    private var webView: WKWebView!
    private var sidebarBrowser: SidebarBrowserController!
    private var sidebarOpen = false
    private let titlebarBrowserButton = NSButton()
    private let titlebarNewTabButton = NSButton()
    private let teachDemoMenuItem = NSMenuItem()
    private var sidebarStateDispatchScheduled = false
    private var savedSidebarWidth: CGFloat {
        get {
            let v = UserDefaults.standard.double(forKey: "sidebarBrowserWidth")
            return v >= 340 ? CGFloat(v) : 520
        }
        set { UserDefaults.standard.set(Double(newValue), forKey: "sidebarBrowserWidth") }
    }
    // Destination we picked for the in-flight download (one .pkg/.dmg at a time).
    private var pendingDownloadDest: URL?
    // Voice conversation mode (push-to-talk STT → web chat → spoken reply).
    private var voice: VoiceController!
    // Dedicated isolated GUI window for zero-Terminal local self-host setup & updates.
    private var setupWindowController: SelfHostSetupWindowController?
    // One-shot access token handoff from local first-admin bootstrap into WKWebView localStorage.
    private var pendingBootstrapAccessToken: (origin: String, token: String)?
    // Disabled menu item at the bottom of the Voice menu showing live status.
    private let voiceStatusItem = NSMenuItem()
    // ⌃⇧Space alias monitor (ticket 8b13ec2b) — see applicationDidFinishLaunching.
    private var ctrlShiftSpaceMonitor: Any?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // If we're running from the DMG or ~/Downloads, offer to move into /Applications
        // first (and relaunch from there). Stops the classic "ran it from the disk image,
        // never installed it, then it broke" trap. Returns true if it's relocating+quitting.
        if relocateToApplicationsIfNeeded() { return }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()   // persistent cookies/localStorage → stays logged in
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        // Voice mode (Q3 slice): the reply watcher clicks the web transcript's
        // own "Read aloud" button — that programmatic click must be allowed to
        // start TTS AUDIO without a fresh user gesture. Scoped to .video (only
        // video still requires a gesture) rather than [] (review L4).
        config.mediaTypesRequiringUserActionForPlayback = .video

        // Let the web app know it's running inside the desktop shell — including
        // self-host management, one-click iMessage helper setup, native dictation,
        // and the native multi-tab Safari/WebKit sidebar browser (replaces iframe).
        let rawDeviceName = (Host.current().localizedName ?? ProcessInfo.processInfo.hostName)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let deviceNameJson: String = {
            guard !rawDeviceName.isEmpty,
                  let data = try? JSONSerialization.data(withJSONObject: [rawDeviceName]),
                  let arr = String(data: data, encoding: .utf8),
                  arr.count >= 2 else { return "null" }
            return String(arr.dropFirst().dropLast())
        }()
        let flag = WKUserScript(
            source: "window.__digbyDesktop = { version: \"\(appVersion())\", platform: \"mac\", deviceName: \(deviceNameJson), canSetupIMessage: true, canDictate: true, canManageSelfHost: true, canSidebarBrowser: true, canSidebarTabs: true, canSidebarAgent: true, canTeachDemo: true };",
            injectionTime: .atDocumentStart, forMainFrameOnly: false)
        config.userContentController.addUserScript(flag)
        // JS → native bridge: window.webkit.messageHandlers.digby.postMessage({...})
        config.userContentController.add(self, name: "digby")

        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 860), configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        // Safari-like UA — improves compatibility with sites that sniff embedded web views.
        webView.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"

        window = NSWindow(
            contentRect: webView.frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "Digby"
        window.setFrameAutosaveName("DigbyMainWindow")   // remembers size/position
        window.minSize = NSSize(width: 720, height: 560)
        window.delegate = self            // so the red ✕ hides instead of quitting

        // Side-by-side split view: Digby on the left, collapsible native Safari/WebKit
        // Sidebar Browser on the right (real residential IP + local WKWebsiteDataStore).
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

        voice = VoiceController(webView: webView)
        voice.onStatusChange = { [weak self] s in
            self?.voiceStatusItem.title = "Status: \(s)"
            // Surface active voice states in the window title; idle returns to plain "Digby".
            let busy = s.hasPrefix("●") || s.hasPrefix("Waiting") || s.hasPrefix("Sending")
                || s.hasPrefix("Speaking") || s.hasPrefix("Transcribing")
            self?.window.title = busy ? "Digby — \(s)" : "Digby"
        }

        buildMenu()
        installCtrlShiftSpaceAlias()
        if DigbyServerConfig.shared.hasConfiguredServer {
            webView.load(URLRequest(url: homeURL))
            if DigbyServerConfig.shared.isLoopbackOrigin {
                probeLocalServerOnLaunch()
            }
        } else {
            openSelfHostSetup(focusUpdate: false)
        }
        NSApp.activate(ignoringOtherApps: true)
        checkForUpdate()
    }

    // Keep running when the window is closed (like Mail/Messages) — the iMessage
    // agent is a separate LaunchAgent and is unaffected either way, but users expect
    // the red ✕ to hide the app, not quit it. Quit via ⌘Q / the menu.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    // Red ✕ → hide the window (keep it + the web session alive), don't destroy it.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    // Clicking the Dock icon (or reopening) with no visible window → bring it back.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
        return true
    }

    // ── Custom URL scheme handoff (digby://connect?server=... & digby://manage) ──
    // Lets a user in Chrome/Safari on any self-hosted Web UI click "Open in Mac App"
    // to hand their exact server origin directly to Digby.app. Always confirms with
    // the user before switching servers so a stray link can never hijack the origin.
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
            // Already pointing at this exact server — just bring the window forward.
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
                setupWindowController?.closeWindow()
                window.makeKeyAndOrderFront(nil)
                webView.load(URLRequest(url: DigbyServerConfig.shared.homeURL))
            }
        }
    }

    // ── Native Split-Sidebar Browser Controls & Agent Relay ───────────────────

    private func setupTitlebarBrowserAccessory() {
        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .trailing

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 176, height: 28))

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

        container.addSubview(titlebarNewTabButton)
        container.addSubview(titlebarBrowserButton)

        NSLayoutConstraint.activate([
            titlebarBrowserButton.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -8),
            titlebarBrowserButton.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            titlebarNewTabButton.trailingAnchor.constraint(equalTo: titlebarBrowserButton.leadingAnchor, constant: -4),
            titlebarNewTabButton.centerYAnchor.constraint(equalTo: container.centerYAnchor),
        ])

        accessory.view = container
        window.addTitlebarAccessoryViewController(accessory)
        updateTitlebarBrowserControls()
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

    func menuNeedsUpdate(_ menu: NSMenu) {
        updateTeachDemoMenuItem()
    }

    // ── First-launch: move into /Applications ──────────────────────────────────
    // Copies Digby.app to /Applications, relaunches from there, ejects the DMG if we
    // came from one, and quits this copy. Returns true when it's taking over launch.
    private func relocateToApplicationsIfNeeded() -> Bool {
        let fm = FileManager.default
        let bundlePath = Bundle.main.bundlePath
        if bundlePath.hasPrefix("/Applications/") { return false }          // already installed
        let fromDMG = bundlePath.hasPrefix("/Volumes/")
        let fromDownloads = bundlePath.contains("/Downloads/")
        guard fromDMG || fromDownloads else { return false }                // dev build / elsewhere — leave it

        let alert = NSAlert()
        alert.messageText = "Move Digby to Applications?"
        alert.informativeText = "Digby works best from your Applications folder. Move it there now and launch it from there? (Recommended)"
        alert.addButton(withTitle: "Move to Applications")
        alert.addButton(withTitle: "Not Now")
        guard alert.runModal() == .alertFirstButtonReturn else { return false }

        let dest = "/Applications/Digby.app"
        do {
            if fm.fileExists(atPath: dest) { try fm.removeItem(atPath: dest) } // replace older copy
            try fm.copyItem(atPath: bundlePath, toPath: dest)
        } catch {
            let e = NSAlert()
            e.messageText = "Couldn't move Digby automatically"
            e.informativeText = "Please drag Digby into your Applications folder manually.\n\n(\(error.localizedDescription))"
            e.runModal()
            return false   // keep running from here so the user isn't left with nothing
        }

        // Relaunch the installed copy once this process exits; eject the DMG too.
        var sh = "sleep 1; open \"\(dest)\""
        if fromDMG {
            let comps = bundlePath.split(separator: "/")            // ["Volumes","<vol>","Digby.app",…]
            if comps.count >= 2 { sh += "; hdiutil detach \"/Volumes/\(comps[1])\" -force" }
        }
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        task.arguments = ["-c", sh]
        try? task.run()

        NSApp.terminate(nil)
        return true
    }

    @objc private func reloadPage() { webView.reload() }
    @objc private func pushToTalkToggled() { voice.togglePushToTalk() }
    @objc private func speakRepliesToggled(_ sender: NSMenuItem) {
        voice.speakReplies = !voice.speakReplies
        sender.state = voice.speakReplies ? .on : .off
    }
    @objc private func goBack() { if webView.canGoBack { webView.goBack() } }
    @objc private func goForward() { if webView.canGoForward { webView.goForward() } }
    @objc private func goHome() { webView.load(URLRequest(url: homeURL)) }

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

    /// When the app launches against a previously saved loopback server
    /// (`http://localhost:...`), asynchronously check whether that local stack
    /// is missing an Administrator account (or missing its install files). If so,
    /// surface the Setup & Admin Recovery window automatically instead of leaving
    /// an upgraded install stranded in guest/non-admin mode.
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
            let loadTarget = {
                self.webView.load(URLRequest(url: target.url))
            }
            // If the webView is already on the same origin, overwrite any stale
            // localStorage accessToken BEFORE navigating so the first /api/auth/me
            // request immediately uses the newly minted ADMIN token.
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
        webView.load(URLRequest(url: homeURL))
    }

    // Ticket ce014662: when the web view is showing an OFF-Digby host (an
    // allowlisted OAuth host the user navigated into — github.com above all,
    // ubiquitous in coding sessions), the plain "Digby" title lied about where
    // the user was and gave no hint a way back existed. Reflect the real host
    // in the window title and flip the standard "View → Home ⇧⌘H" item's
    // key-equivalent-modifier optics by titling it explicitly. Voice status
    // keeps its suffix on the Digby host only — off-host the host wins.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        defer { injectPendingBootstrapTokenIfNeeded(for: webView.url) }
        guard let host = webView.url?.host, !host.isEmpty else { window.title = "Digby"; return }
        let isDigby = DigbyServerConfig.shared.isAppHost(host)
        window.title = isDigby ? "Digby" : "Digby — \(host)"
        scheduleSidebarBrowserStateDispatch()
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

    // Downloads (.pkg/.dmg/the iMessage helper) are handled by WKWebView's OWN native
    // downloader — NOT by handing the URL to the system browser. Handing an https
    // download URL to NSWorkspace routes it to whatever app claims digby.ai (e.g. a
    // leftover Chrome PWA), which renders the raw binary as garbled text. Downloading
    // in-app writes the real bytes to ~/Downloads and opens the installer directly,
    // bypassing the browser and its service worker entirely.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url

        // 1. `download` attribute / server-flagged download → native in-app download
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download); return
        }
        // 2. Known downloadable file extensions (e.g. /DigbyAgent.pkg, /Digby.dmg)
        if let url = url, downloadExtensions.contains(url.pathExtension.lowercased()) {
            decisionHandler(.download); return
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

    // Catch downloads detected by content type (attachments without a clear extension).
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download); return
        }
        decisionHandler(.allow)
    }

    // ── Native download handling (WKDownloadDelegate) ──────────────────────────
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
        // Don't clobber an existing file — append " (1)", " (2)"…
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
        // Reveal it in Finder and open it (a .pkg launches Installer; a .dmg mounts).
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

    // ── iMessage helper: in-app setup of the bundled agent (JS → native) ───────
    // IMessageCard.tsx posts here when running inside the desktop app. We write the
    // LaunchAgent for the Node agent bundled in Contents/Resources and start it —
    // no separate .pkg download, no Installer. The pairing code rides in the env so
    // the agent pairs silently; it then prompts for Full Disk Access itself.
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
            // Only opens the isolated local setup window — never runs shell commands silently from remote JS.
            DispatchQueue.main.async { [weak self] in
                self?.openSelfHostSetup(focusUpdate: true)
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
        case "startTeachDemo":
            handleStartTeachDemo(body)
        case "stopTeachDemo":
            handleStopTeachDemo()
        case "voice":   // VoiceMode.swift: reply-watcher events (replyStarted/Timeout/Failed)
                        // + the composer mic's `dictate` toggle (2026-10-20 —
                        // the web mic button hands its gesture to the native
                        // recorder; `canDictate` in the injected flag above
                        // advertises it).
            voice.handleBridgeEvent(body)
        default:
            break
        }
    }

    private func setupIMessageAgent(pairingCode: String, apiBase: String) {
        let fm = FileManager.default
        // 405927c9: never clobber a self-managed agent (label com.digby.agent,
        // installed by the one-line installer). It self-updates and outranks
        // this bundled helper — the old unconditional overwrite installed a
        // helper frozen at the app's build (0.6.3 in the served 0.1.10 DMG)
        // over a NEWER agent, and the two then polled with the same token,
        // flapping the Mac's reported version ("still says I have old 0.63").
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
        let nodeBin = dir + "/DigbyHelper"   // the bundled Node runtime (recognizable in Full Disk Access)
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
        // (Re)load into the logged-in user's GUI launchd domain.
        let uid = getuid()
        _ = runLaunchctl(["bootout", "gui/\(uid)", plistPath])        // ignore: not loaded yet
        if !runLaunchctl(["bootstrap", "gui/\(uid)", plistPath]) {
            _ = runLaunchctl(["load", plistPath])                      // legacy fallback
        }
        // The agent now pairs (via DIGBY_PAIR_CODE) and, on first run, prompts for
        // Full Disk Access itself. The web UI's status poll flips to "connected".
    }

    private func disconnectIMessageAgent() {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let plistPath = "\(home)/Library/LaunchAgents/ai.digby.imessage-agent.plist"
        _ = runLaunchctl(["bootout", "gui/\(getuid())", plistPath])
        try? FileManager.default.removeItem(atPath: plistPath)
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

    // window.open / target=_blank → load in the same web view (keeps OAuth popups working).
    // Ticket ce014662 (2026-09-28): this funnel used to force-load EVERY _blank
    // request in-place — including links to hosts outside `keepInApp` — and a
    // programmatic webView.load() reaches decidePolicyFor with navigationType
    // .other, which BYPASSES the external→NSWorkspace branch (it only fires on
    // .linkActivated). Chat markdown renders every link as target="_blank", so
    // clicking any external link replaced the whole app with the external page
    // and no visible way back (only hidden ⌘[ / swipe). Route non-allowlisted
    // hosts to the default browser here; allowlisted hosts keep the in-place
    // funnel so OAuth popups (google/github sign-in) still complete.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.targetFrame == nil {
            if let url = navigationAction.request.url, let host = url.host, (!keepInApp(host) || !isOAuthURL(url)) {
                openInSidebarBrowser(url)
                return nil
            }
            webView.load(navigationAction.request)
        }
        return nil
    }

    // ── File-picker support (ticket 8a25754c) ─────────────────────────────────
    // macOS WKWebView has NO default file picker: without this WKUIDelegate
    // method, JS `.click()` on <input type="file"> is SILENTLY DROPPED — no
    // panel, no error. That was the dead paperclip in BOTH composers (normal
    // chat + coding sessions share this shell), while drag-and-drop kept
    // working (native WebKit drag machinery never asks the UI delegate).
    // Present a real NSOpenPanel honoring the input's accept list, and hand
    // the picked file URLs back to the page.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.resolvesAliases = true
        // NOTE: the DOM `accept` filter is not exposed through WKOpenPanelParameters,
        // so the panel stays permissive (all files). The web app still gates per-file
        // after selection — a too-narrow native filter would silently hide files.
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    // ── Lightweight self-update check ──────────────────────────────────────────
    // Self-hosted instances check GitHub Releases (canada-quant/digby) first so a
    // bundled template desktop-latest.json pointing at digby.ai never hijacks a
    // self-hosted user's update feed. Cloud/default origin checks <origin>/desktop-latest.json
    // first, with GitHub Releases as fallback.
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
                // Fallback: allow a self-hoster's own <origin>/desktop-latest.json ONLY if it
                // serves a DMG from the same host (never redirecting a self-hoster to digby.ai).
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
            // Download the .dmg through the in-app native downloader (WKDownloadDelegate):
            // loading it triggers decidePolicyFor → .download (the .dmg extension / octet
            // MIME), so it saves to ~/Downloads and opens — the page does NOT navigate.
            // We must NOT use NSWorkspace.open here: that hands the URL to whatever app
            // claims digby.ai (e.g. a Chrome PWA), which renders the raw bytes as garbled text.
            webView.load(URLRequest(url: u))
        }
    }

    private func buildMenu() {
        let mainMenu = NSMenu()

        let appItem = NSMenuItem(); mainMenu.addItem(appItem)
        let appMenu = NSMenu(); appItem.submenu = appMenu
        appMenu.addItem(withTitle: "About Digby", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        let changeServerItem = NSMenuItem(title: "Change Server…", action: #selector(promptChangeServer), keyEquivalent: ""); changeServerItem.target = self
        appMenu.addItem(changeServerItem)
        let checkUpdates = NSMenuItem(title: "Check for Updates…", action: #selector(checkForUpdateManual), keyEquivalent: ""); checkUpdates.target = self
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
        let ptt = NSMenuItem(title: "Push to Talk", action: #selector(pushToTalkToggled), keyEquivalent: " ")
        ptt.keyEquivalentModifierMask = [.shift, .command]   // ⇧⌘Space — free of Spotlight (⌘Space)
        ptt.target = self
        voiceMenu.addItem(ptt)
        let speakToggle = NSMenuItem(title: "Speak Replies Automatically", action: #selector(speakRepliesToggled(_:)), keyEquivalent: "")
        speakToggle.target = self
        speakToggle.state = voice.speakReplies ? .on : .off
        voiceMenu.addItem(speakToggle)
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

    /// ⌃⇧Space ALIAS for Push to Talk (ticket 8b13ec2b). A menu item carries
    /// exactly one keyEquivalent, and the PTT item is ⇧⌘Space — the owner
    /// reached for ⌃⇧Space ("control shift space") and got a no-op. A LOCAL
    /// event monitor (fires only while Digby is frontmost — never a global
    /// tap, no Accessibility permission) binds the alias to the same
    /// voice.togglePushToTalk() entry point, which is what triggers the
    /// microphone TCC request. Returned events pass through untouched.
    private func installCtrlShiftSpaceAlias() {
        ctrlShiftSpaceMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self = self,
                  event.window === self.window,
                  event.modifierFlags.contains(.control),
                  event.modifierFlags.contains(.shift),
                  !event.modifierFlags.contains(.command),
                  !event.modifierFlags.contains(.option),
                  event.keyCode == 49 else { return event }
            self.voice.togglePushToTalk()
            return nil  // consumed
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
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
