import Cocoa
import WebKit

/// Native Safari/WebKit (`WKWebView`) multi-tab sidebar browser pane for the
/// Digby macOS desktop app.
///
/// Serves three jobs in one native pane:
///   1. Multi-tab everyday side-by-side browsing: open the In-App Browser anytime
///      from the titlebar button, the Browser sidebar tab, or `⇧⌘B`; open,
///      switch, and close multiple tabs with `target="_blank"` & OAuth popups
///      preserved natively (including `window.opener`).
///   2. Agent-driven multi-tab browser automation (v0.2.1+ / v0.2.6+): Digby's
///      browser agent can list, open, switch, close, inspect, snapshot, click,
///      type, scroll, and capture native WebKit snapshots across ALL open tabs —
///      using the user's real residential IP, real Safari/WebKit TLS/JS
///      fingerprint, and persistent local cookies, with instant 120fps native
///      human takeover.
///   3. Teach Digby (Watch Me Once / G18): record user workflows with dual JS +
///      Swift client-side secret redaction.

/// Weak trampoline so WKUserContentController never retains SidebarBrowserController.
private final class WeakTeachMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: SidebarBrowserController?
    init(_ target: SidebarBrowserController) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.handleTeachScriptMessage(message)
    }
}

/// One native WKWebView tab inside SidebarBrowserController.
private final class SidebarTab {
    let id: String
    var webView: WKWebView
    var url: URL?
    var title: String = "New Tab"
    var isLoading: Bool = false
    var estimatedProgress: Double = 0.0
    var canGoBack: Bool = false
    var canGoForward: Bool = false
    var isAgentDriving: Bool = false
    var kvoObservations: [NSKeyValueObservation] = []
    var pendingNavCompletion: ((Error?) -> Void)?
    var pendingNavTimeout: DispatchWorkItem?
    var pendingPingTimeout: DispatchWorkItem?

    init(id: String, webView: WKWebView, url: URL? = nil) {
        self.id = id
        self.webView = webView
        self.url = url
        if let host = url?.host, !host.isEmpty {
            self.title = host.replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression)
        }
    }

    var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty && trimmed != "about:blank" {
            return trimmed
        }
        if let host = (webView.url ?? url)?.host, !host.isEmpty {
            return host.replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression)
        }
        return "New Tab"
    }

    var resolvedURLString: String {
        let s = (webView.url ?? url)?.absoluteString ?? ""
        return s == "about:blank" ? "" : s
    }

    var isBlank: Bool {
        let s = resolvedURLString
        return s.isEmpty
    }

    func invalidateTimersAndKVO() {
        kvoObservations.forEach { $0.invalidate() }
        kvoObservations.removeAll()
        pendingNavTimeout?.cancel()
        pendingNavTimeout = nil
        pendingPingTimeout?.cancel()
        pendingPingTimeout = nil
    }
}

/// Appearance-reactive surface view that resolves semantic `NSColor` values
/// dynamically inside `updateLayer()` under the view's live `effectiveAppearance`.
/// Prevents the macOS AppKit `CALayer.cgColor` trap where colors snapshotted in
/// `init()` (while detached from the window or before an Auto Light/Dark switch)
/// freeze dark backgrounds behind Light Mode labels and SF Symbols.
private final class DynamicChromeView: NSView {
    var fillColor: NSColor? {
        didSet { needsDisplay = true }
    }
    var strokeColor: NSColor? {
        didSet { needsDisplay = true }
    }
    var strokeWidth: CGFloat = 0 {
        didSet { needsDisplay = true }
    }
    var cornerRadiusValue: CGFloat = 0 {
        didSet {
            layer?.cornerRadius = cornerRadiusValue
            needsDisplay = true
        }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var wantsUpdateLayer: Bool { true }

    override func updateLayer() {
        guard let layer = layer else { return }
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer.backgroundColor = (fillColor ?? .clear).cgColor
            layer.borderColor = strokeColor?.cgColor
            layer.borderWidth = strokeColor == nil ? 0 : strokeWidth
            layer.cornerRadius = cornerRadiusValue
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        needsDisplay = true
    }
}

/// Compact native macOS tab pill rendered in the sidebar browser tab strip.
private final class SidebarTabPillView: NSView {
    let tabId: String
    var onSelect: (() -> Void)?
    var onClose: (() -> Void)?

    private let isActive: Bool
    private let dotView = DynamicChromeView(frame: .zero)
    private let titleLabel = NSTextField(labelWithString: "")
    private let closeBtn = NSButton()

    init(tabId: String, title: String, tooltip: String, active: Bool, loading: Bool, agentDriving: Bool, showClose: Bool) {
        self.tabId = tabId
        self.isActive = active
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
        layer?.cornerRadius = 7
        toolTip = tooltip

        dotView.translatesAutoresizingMaskIntoConstraints = false
        dotView.cornerRadiusValue = 3
        if agentDriving {
            dotView.fillColor = .controlAccentColor
            dotView.isHidden = false
        } else if loading {
            dotView.fillColor = .systemOrange
            dotView.isHidden = false
        } else {
            dotView.fillColor = nil
            dotView.isHidden = true
        }

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.stringValue = title
        titleLabel.font = NSFont.systemFont(ofSize: 11.5, weight: active ? .medium : .regular)
        titleLabel.textColor = active ? .labelColor : .secondaryLabelColor
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        closeBtn.translatesAutoresizingMaskIntoConstraints = false
        closeBtn.isBordered = false
        closeBtn.wantsLayer = true
        closeBtn.layer?.cornerRadius = 4
        closeBtn.toolTip = "Close Tab"
        closeBtn.target = self
        closeBtn.action = #selector(closeClicked)
        if let img = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Close Tab") {
            closeBtn.image = img.withSymbolConfiguration(.init(pointSize: 9, weight: .semibold))
        } else {
            closeBtn.title = "×"
        }
        closeBtn.contentTintColor = .secondaryLabelColor
        closeBtn.isHidden = !showClose

        addSubview(dotView)
        addSubview(titleLabel)
        addSubview(closeBtn)

        let leadingTitleAnchor: NSLayoutConstraint
        if dotView.isHidden {
            leadingTitleAnchor = titleLabel.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8)
        } else {
            leadingTitleAnchor = titleLabel.leadingAnchor.constraint(equalTo: dotView.trailingAnchor, constant: 5)
        }

        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: 24),
            widthAnchor.constraint(greaterThanOrEqualToConstant: 78),
            widthAnchor.constraint(lessThanOrEqualToConstant: 170),

            dotView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 7),
            dotView.centerYAnchor.constraint(equalTo: centerYAnchor),
            dotView.widthAnchor.constraint(equalToConstant: 6),
            dotView.heightAnchor.constraint(equalToConstant: 6),

            leadingTitleAnchor,
            titleLabel.centerYAnchor.constraint(equalTo: centerYAnchor),
            titleLabel.trailingAnchor.constraint(equalTo: showClose ? closeBtn.leadingAnchor : trailingAnchor, constant: showClose ? -3 : -8),

            closeBtn.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -4),
            closeBtn.centerYAnchor.constraint(equalTo: centerYAnchor),
            closeBtn.widthAnchor.constraint(equalToConstant: 16),
            closeBtn.heightAnchor.constraint(equalToConstant: 16),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var wantsUpdateLayer: Bool { true }

    override func updateLayer() {
        guard let layer = layer else { return }
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer.cornerRadius = 7
            if isActive {
                let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                layer.backgroundColor = (isDark ? NSColor.white.withAlphaComponent(0.12) : NSColor.controlBackgroundColor).cgColor
                layer.borderWidth = 1
                layer.borderColor = (isDark ? NSColor.white.withAlphaComponent(0.16) : NSColor.separatorColor).cgColor
            } else {
                layer.backgroundColor = NSColor.clear.cgColor
                layer.borderWidth = 0
                layer.borderColor = nil
            }
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {
        let loc = convert(event.locationInWindow, from: nil)
        if !closeBtn.isHidden && closeBtn.frame.contains(loc) {
            super.mouseDown(with: event)
            return
        }
        onSelect?()
    }

    @objc private func closeClicked() {
        onClose?()
    }
}

final class SidebarBrowserController: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, NSTextFieldDelegate {
    let containerView: NSView

    private var tabs: [SidebarTab] = []
    private var activeTabIndex: Int = 0
    private var nextTabSeq: Int = 1
    private let maxTabs = 16

    /// Active tab's WKWebView (preserved for compatibility with existing callers).
    var webView: WKWebView {
        if tabs.indices.contains(activeTabIndex) {
            return tabs[activeTabIndex].webView
        }
        return ensureAtLeastOneTab().webView
    }

    private var activeTab: SidebarTab {
        if tabs.indices.contains(activeTabIndex) {
            return tabs[activeTabIndex]
        }
        return ensureAtLeastOneTab()
    }

    var tabCount: Int { tabs.count }

    // Tab strip chrome (multi-tab bar)
    private let tabBarView = DynamicChromeView(frame: .zero)
    private let tabScrollView = NSScrollView()
    private let tabStackView = NSStackView()
    private let newTabButton = NSButton()

    // Navigation toolbar chrome
    private let toolbarView = DynamicChromeView(frame: .zero)
    private let backButton = NSButton()
    private let forwardButton = NSButton()
    private let reloadButton = NSButton()
    private let urlField = NSTextField()
    private let teachButton = NSButton()
    private let openExternalButton = NSButton()
    private let closeButton = NSButton()
    private let progressFill = DynamicChromeView(frame: .zero)
    private var progressWidthConstraint: NSLayoutConstraint!

    // Collapsible agent status banner (shown while Digby is driving, paused for takeover, or recording a Teach demo).
    private let agentBannerView = DynamicChromeView(frame: .zero)
    private let agentBannerDot = DynamicChromeView(frame: .zero)
    private let agentBannerLabel = NSTextField(labelWithString: "")
    private let agentBannerButton = NSButton()
    private var agentBannerHeightConstraint: NSLayoutConstraint!
    private var agentBannerMode: String = "idle"
    private var activeAgentRunId: String?
    private var activeAgentTabId: String?
    private var passkeyHintDismissed = false
    private var showingPasskeyHint = false

    // Host container holding all tabs' WKWebViews stacked in z-order.
    private let webViewHost = NSView()

    // Teach Digby (Watch Me Once / G18) recording state.
    private(set) var isTeaching = false
    private var teachStartURL: String = ""
    private var recordedDemoSteps: [[String: Any]] = []
    private var lastRecordedNavURL: String = ""
    private let maxRecordedDemoSteps = 100

    private var pendingDownloadDests: [ObjectIdentifier: URL] = [:]
    private weak var hostWindow: NSWindow?

    var onClose: (() -> Void)?
    var onAgentTakeOver: ((String) -> Void)?
    var onAgentHandBack: ((String) -> Void)?
    var onTeachDemoUpdate: (([String: Any]) -> Void)?
    var onStateChange: (() -> Void)?

    var currentURL: URL? {
        guard tabs.indices.contains(activeTabIndex) else { return nil }
        let t = tabs[activeTabIndex]
        let u = t.webView.url ?? t.url
        if u?.absoluteString == "about:blank" { return nil }
        return u
    }

    init(hostWindow: NSWindow) {
        self.hostWindow = hostWindow
        let rootChrome = DynamicChromeView(frame: NSRect(x: 0, y: 0, width: 520, height: 860))
        rootChrome.fillColor = .windowBackgroundColor
        self.containerView = rootChrome
        super.init()
        setupChrome()
        setupLayout()
        _ = ensureAtLeastOneTab()
        rebuildTabBar()
        syncToolbarToActiveTab()
    }

    deinit {
        for tab in tabs {
            tab.invalidateTimersAndKVO()
        }
    }

    // MARK: - Tab Management API

    @discardableResult
    private func ensureAtLeastOneTab() -> SidebarTab {
        if !tabs.isEmpty {
            if !tabs.indices.contains(activeTabIndex) { activeTabIndex = 0 }
            return tabs[activeTabIndex]
        }
        let wv = makeWebView(configuration: nil)
        let tab = SidebarTab(id: makeTabId(), webView: wv, url: nil)
        tabs.append(tab)
        activeTabIndex = 0
        mountTabWebView(tab)
        observeTab(tab)
        updateTabVisibility()
        return tab
    }

    private func makeTabId() -> String {
        let id = "tab_\(nextTabSeq)"
        nextTabSeq += 1
        return id
    }

    private func makeWebView(configuration: WKWebViewConfiguration?) -> WKWebView {
        let config = configuration ?? {
            let c = WKWebViewConfiguration()
            c.websiteDataStore = .default()
            c.preferences.javaScriptCanOpenWindowsAutomatically = true
            return c
        }()
        // Re-register safely in case a popup inherited the parent tab's WKUserContentController.
        config.userContentController.removeScriptMessageHandler(forName: "digbyTeach")
        config.userContentController.add(WeakTeachMessageHandler(self), name: "digbyTeach")

        // Apple blocks macOS platform Passkeys (Touch ID / iCloud Keychain WebAuthn)
        // inside third-party WKWebViews unless the app owns the site via Associated
        // Domains, yet WebKit still reports platform passkeys as available — trapping
        // users on Google Sign-In's "Something went wrong, try again" screen.
        // Honestly report platform passkey unavailability so Google & other IdPs
        // immediately offer working 2FA (Google Prompt on phone, Authenticator TOTP, SMS).
        let webAuthnShim = WKUserScript(
            source: """
            (function() {
              if (window.__digbyWebAuthnShim) return;
              window.__digbyWebAuthnShim = true;
              try {
                if (typeof window.PublicKeyCredential !== 'undefined') {
                  window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = function() {
                    return Promise.resolve(false);
                  };
                  if (typeof window.PublicKeyCredential.isConditionalMediationAvailable === 'function') {
                    window.PublicKeyCredential.isConditionalMediationAvailable = function() {
                      return Promise.resolve(false);
                    };
                  }
                  if (typeof window.PublicKeyCredential.getClientCapabilities === 'function') {
                    const origCaps = window.PublicKeyCredential.getClientCapabilities.bind(window.PublicKeyCredential);
                    window.PublicKeyCredential.getClientCapabilities = function() {
                      return origCaps().then(function(caps) {
                        return Object.assign({}, caps, {
                          userVerifyingPlatformAuthenticator: false,
                          conditionalGet: false,
                          conditionalCreate: false
                        });
                      }).catch(function() {
                        return { userVerifyingPlatformAuthenticator: false, conditionalGet: false, conditionalCreate: false };
                      });
                    };
                  }
                }
              } catch (e) {}
            })();
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        )
        config.userContentController.addUserScript(webAuthnShim)

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.translatesAutoresizingMaskIntoConstraints = false
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = true
        // Native Safari UA so sites render full desktop web pages without embedded-webview blocks.
        wv.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
        return wv
    }

    private func mountTabWebView(_ tab: SidebarTab) {
        let wv = tab.webView
        webViewHost.addSubview(wv)
        NSLayoutConstraint.activate([
            wv.topAnchor.constraint(equalTo: webViewHost.topAnchor),
            wv.leadingAnchor.constraint(equalTo: webViewHost.leadingAnchor),
            wv.trailingAnchor.constraint(equalTo: webViewHost.trailingAnchor),
            wv.bottomAnchor.constraint(equalTo: webViewHost.bottomAnchor),
        ])
    }

    private func updateTabVisibility() {
        for (idx, tab) in tabs.enumerated() {
            tab.webView.isHidden = (idx != activeTabIndex)
        }
    }

    private func tab(for targetWebView: WKWebView) -> SidebarTab? {
        return tabs.first(where: { $0.webView === targetWebView })
    }

    private func tabIndex(for tab: SidebarTab) -> Int? {
        return tabs.firstIndex(where: { $0.id == tab.id })
    }

    func tabsPayload() -> [[String: Any]] {
        return tabs.enumerated().map { idx, tab in
            [
                "index": idx,
                "id": tab.id,
                "url": tab.resolvedURLString,
                "title": tab.displayTitle,
                "active": idx == activeTabIndex,
                "isLoading": tab.isLoading,
                "agentDriving": tab.isAgentDriving,
            ]
        }
    }

    func statePayload(open: Bool) -> [String: Any] {
        return [
            "open": open,
            "activeTabIndex": activeTabIndex,
            "currentUrl": activeTab.resolvedURLString,
            "tabs": tabsPayload(),
            "agentMode": agentBannerMode,
            "isTeaching": isTeaching,
        ]
    }

    private func formattedTabsSummary() -> String {
        let lines = tabs.enumerated().map { idx, tab -> String in
            let star = (idx == activeTabIndex) ? "*" : ""
            let urlStr = tab.resolvedURLString.isEmpty ? "about:blank" : tab.resolvedURLString
            let loadingNote = tab.isLoading ? " [loading]" : ""
            return "[\(idx)]\(star) \(tab.displayTitle) — \(urlStr)\(loadingNote)"
        }
        return "Open tabs (\(tabs.count)):\n" + lines.joined(separator: "\n")
    }

    private func notifyStateChange() {
        DispatchQueue.main.async { [weak self] in
            self?.onStateChange?()
        }
    }

    // MARK: - Public API

    /// Navigate the active tab to `url`.
    func open(url: URL) {
        let tab = activeTab
        load(url: url, in: tab)
    }

    /// Open `url` preserving existing open tabs: if a tab is already on that exact
    /// URL switch to it; if `preferNewTab` or the active tab already holds a
    /// loaded page (and we haven't hit `maxTabs`), open a new tab; otherwise load
    /// in the active blank tab.
    func openSmart(url: URL, preferNewTab: Bool = false) {
        let targetAbs = url.absoluteString
        if !preferNewTab, let existingIdx = tabs.firstIndex(where: { $0.resolvedURLString == targetAbs }) {
            selectTab(at: existingIdx)
            return
        }
        if (preferNewTab || !activeTab.isBlank) && tabs.count < maxTabs {
            _ = newTab(url: url, activate: true, focusBar: false)
            return
        }
        open(url: url)
    }

    @discardableResult
    func newTab(url: URL? = nil, activate: Bool = true, focusBar: Bool = false) -> Int {
        if tabs.count >= maxTabs {
            // Reuse the active tab if we are at the safety cap.
            if let u = url { open(url: u) }
            if focusBar { focusAddressBar() }
            return activeTabIndex
        }
        let wv = makeWebView(configuration: nil)
        let tab = SidebarTab(id: makeTabId(), webView: wv, url: url)
        tabs.append(tab)
        let newIndex = tabs.count - 1
        mountTabWebView(tab)
        observeTab(tab)
        if activate {
            activeTabIndex = newIndex
        }
        updateTabVisibility()
        if let u = url {
            load(url: u, in: tab)
        } else {
            rebuildTabBar()
            syncToolbarToActiveTab()
            notifyStateChange()
        }
        if focusBar && activate {
            focusAddressBar()
        }
        return newIndex
    }

    @discardableResult
    func selectTab(at index: Int) -> Bool {
        guard tabs.indices.contains(index) else { return false }
        activeTabIndex = index
        updateTabVisibility()
        rebuildTabBar()
        syncToolbarToActiveTab()
        notifyStateChange()
        return true
    }

    @discardableResult
    func selectTab(id: String) -> Bool {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return false }
        return selectTab(at: idx)
    }

    func selectNextTab() {
        guard tabs.count > 1 else { return }
        selectTab(at: (activeTabIndex + 1) % tabs.count)
    }

    func selectPreviousTab() {
        guard tabs.count > 1 else { return }
        selectTab(at: (activeTabIndex - 1 + tabs.count) % tabs.count)
    }

    @discardableResult
    func closeTab(at index: Int, allowCloseSidebar: Bool = true) -> Bool {
        guard tabs.indices.contains(index) else { return false }
        let removed = tabs[index]
        finishPendingNav(on: removed, error: NSError(
            domain: "DigbySidebarBrowser",
            code: -1003,
            userInfo: [NSLocalizedDescriptionKey: "Tab closed"]
        ))
        removed.webView.stopLoading()
        removed.invalidateTimersAndKVO()
        removed.webView.removeFromSuperview()
        tabs.remove(at: index)

        if tabs.isEmpty {
            _ = ensureAtLeastOneTab()
            rebuildTabBar()
            syncToolbarToActiveTab()
            notifyStateChange()
            if allowCloseSidebar {
                onClose?()
            }
            return true
        }

        if activeTabIndex >= tabs.count {
            activeTabIndex = tabs.count - 1
        } else if index < activeTabIndex {
            activeTabIndex = max(0, activeTabIndex - 1)
        }
        updateTabVisibility()
        rebuildTabBar()
        syncToolbarToActiveTab()
        notifyStateChange()
        return true
    }

    @discardableResult
    func closeTab(id: String, allowCloseSidebar: Bool = true) -> Bool {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return false }
        return closeTab(at: idx, allowCloseSidebar: allowCloseSidebar)
    }

    func closeActiveTab(allowCloseSidebar: Bool = true) {
        _ = closeTab(at: activeTabIndex, allowCloseSidebar: allowCloseSidebar)
    }

    private func load(url: URL, in tab: SidebarTab) {
        tab.url = url
        if tab.title == "New Tab", let host = url.host, !host.isEmpty {
            tab.title = host.replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression)
        }
        if tab === activeTab {
            urlField.stringValue = url.absoluteString
        }
        tab.webView.load(URLRequest(url: url))
        rebuildTabBar()
        notifyStateChange()
    }

    func focusAddressBar() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.hostWindow?.makeFirstResponder(self.urlField)
            self.urlField.selectText(nil)
        }
    }

    /// Update the collapsible agent status bar above the WebView.
    func setAgentStatus(mode: String, runId: String?, reason: String?, tabIndex: Int? = nil) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.agentBannerMode = mode
            if let r = runId, !r.isEmpty { self.activeAgentRunId = r }
            for t in self.tabs { t.isAgentDriving = false }

            switch mode {
            case "driving":
                let targetIdx = (tabIndex != nil && self.tabs.indices.contains(tabIndex!)) ? tabIndex! : self.activeTabIndex
                if self.tabs.indices.contains(targetIdx) {
                    self.tabs[targetIdx].isAgentDriving = true
                    self.activeAgentTabId = self.tabs[targetIdx].id
                }
                self.agentBannerView.isHidden = false
                self.agentBannerHeightConstraint.constant = 34
                self.agentBannerView.fillColor = NSColor.controlAccentColor.withAlphaComponent(0.12)
                self.agentBannerDot.fillColor = .controlAccentColor
                let tabSuffix = self.tabs.count > 1 ? " (Tab \(targetIdx + 1))" : ""
                let msg = (reason?.isEmpty == false) ? reason! : "Digby is browsing in your native sidebar\(tabSuffix)…"
                self.agentBannerLabel.stringValue = msg
                self.agentBannerButton.title = "Take over"
                self.agentBannerButton.isHidden = (self.activeAgentRunId == nil)
            case "takeover":
                let targetIdx = (tabIndex != nil && self.tabs.indices.contains(tabIndex!)) ? tabIndex! : self.activeTabIndex
                if self.tabs.indices.contains(targetIdx) {
                    self.activeAgentTabId = self.tabs[targetIdx].id
                }
                self.agentBannerView.isHidden = false
                self.agentBannerHeightConstraint.constant = 38
                self.agentBannerView.fillColor = NSColor.systemOrange.withAlphaComponent(0.18)
                self.agentBannerDot.fillColor = .systemOrange
                let msg = (reason?.isEmpty == false)
                    ? "Your turn: \(reason!)"
                    : "Your turn — interact directly below, then hand back to Digby."
                self.agentBannerLabel.stringValue = msg
                self.agentBannerButton.title = "Hand back to Digby"
                self.agentBannerButton.isHidden = (self.activeAgentRunId == nil)
            default:
                self.agentBannerMode = "idle"
                self.activeAgentRunId = nil
                self.activeAgentTabId = nil
                if self.isTeaching {
                    self.updateTeachChrome()
                } else {
                    self.updatePasskeyHintBanner()
                }
            }
            self.rebuildTabBar()
            self.containerView.layoutSubtreeIfNeeded()
            self.notifyStateChange()
        }
    }

    // MARK: - Teach Digby (Watch Me Once / G18) Recorder

    /// Start watching user interactions in this sidebar WKWebView (`navigate`,
    /// `click`, `fill`, `select`, `submit`). Sensitive fields (passwords, OTPs,
    /// payment cards, CVV, tokens, secrets) are redacted locally in BOTH JS and
    /// Swift before any step is stored or emitted to the web app.
    func startTeachDemo(startUrl: URL? = nil) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.isTeaching = true
            self.recordedDemoSteps = []
            self.lastRecordedNavURL = ""
            self.teachStartURL = ""

            if let u = startUrl,
               let scheme = u.scheme?.lowercased(),
               scheme == "http" || scheme == "https" {
                self.teachStartURL = Self.scrubUrlForDemo(u.absoluteString)
                self.open(url: u)
            } else if let current = self.webView.url ?? self.currentURL,
                      let scheme = current.scheme?.lowercased(),
                      scheme == "http" || scheme == "https" {
                let safe = Self.scrubUrlForDemo(current.absoluteString)
                self.teachStartURL = safe
                self.recordNavigationIfNeeded(rawUrl: current.absoluteString)
                self.injectTeachRecorderScript(into: self.webView)
            }

            // Inject into all currently loaded tabs so multi-tab workflows record seamlessly too.
            for tab in self.tabs {
                if tab.webView !== self.webView, !tab.isBlank {
                    self.injectTeachRecorderScript(into: tab.webView)
                }
            }

            self.updateTeachChrome()
            self.emitTeachDemoUpdate(status: "recording")
            self.notifyStateChange()
        }
    }

    /// Stop watching user interactions and emit the finalized redacted step list.
    @discardableResult
    func stopTeachDemo() -> [String: Any] {
        isTeaching = false
        for tab in tabs {
            tab.webView.evaluateJavaScript("window.__digbyTeachActive = false;", completionHandler: nil)
        }
        let payload = buildTeachDemoPayload(status: "stopped")
        DispatchQueue.main.async { [weak self] in
            self?.updateTeachChrome()
            self?.onTeachDemoUpdate?(payload)
            self?.notifyStateChange()
        }
        return payload
    }

    @objc private func toggleTeachDemo() {
        if isTeaching {
            _ = stopTeachDemo()
        } else {
            startTeachDemo(startUrl: nil)
        }
    }

    private func buildTeachDemoPayload(status: String) -> [String: Any] {
        let currentSafe = Self.scrubUrlForDemo((webView.url ?? currentURL)?.absoluteString ?? "")
        let resolvedStart = teachStartURL.isEmpty ? currentSafe : teachStartURL
        return [
            "recording": isTeaching,
            "status": status,
            "startUrl": resolvedStart,
            "currentUrl": currentSafe,
            "steps": recordedDemoSteps,
        ]
    }

    private func emitTeachDemoUpdate(status: String) {
        let payload = buildTeachDemoPayload(status: status)
        onTeachDemoUpdate?(payload)
    }

    private func updateTeachChrome() {
        let update = { [weak self] in
            guard let self = self else { return }
            if self.isTeaching {
                self.teachButton.title = "Stop"
                self.teachButton.toolTip = "Stop Teaching Digby"
                if let img = NSImage(systemSymbolName: "stop.circle.fill", accessibilityDescription: "Stop Teaching") {
                    self.teachButton.image = img.withSymbolConfiguration(.init(pointSize: 12, weight: .semibold))
                }
                self.teachButton.contentTintColor = .systemRed
            } else {
                self.teachButton.title = "Teach"
                self.teachButton.toolTip = "Teach Digby (Watch Me Once)"
                if let img = NSImage(systemSymbolName: "record.circle", accessibilityDescription: "Teach Digby") {
                    self.teachButton.image = img.withSymbolConfiguration(.init(pointSize: 12, weight: .medium))
                }
                self.teachButton.contentTintColor = .labelColor
            }

            // Show the teach recording banner when the browser agent banner is idle.
            if self.agentBannerMode == "idle" {
                if self.isTeaching {
                    self.showingPasskeyHint = false
                    self.agentBannerView.isHidden = false
                    self.agentBannerHeightConstraint.constant = 36
                    self.agentBannerView.fillColor = NSColor.systemRed.withAlphaComponent(0.12)
                    self.agentBannerDot.fillColor = .systemRed
                    let n = self.recordedDemoSteps.count
                    let stepWord = (n == 1) ? "step" : "steps"
                    self.agentBannerLabel.stringValue = "Teaching Digby — \(n) \(stepWord) recorded (secrets auto-redacted)"
                    self.agentBannerButton.title = "Stop Teaching"
                    self.agentBannerButton.isHidden = false
                } else {
                    self.updatePasskeyHintBanner()
                }
                self.containerView.layoutSubtreeIfNeeded()
            }
        }
        if Thread.isMainThread { update() } else { DispatchQueue.main.async(execute: update) }
    }

    private func recordNavigationIfNeeded(rawUrl: String) {
        guard isTeaching else { return }
        guard let u = URL(string: rawUrl),
              let scheme = u.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else { return }
        let safeUrl = Self.scrubUrlForDemo(rawUrl)
        guard !safeUrl.isEmpty, safeUrl != lastRecordedNavURL else { return }
        lastRecordedNavURL = safeUrl
        if teachStartURL.isEmpty { teachStartURL = safeUrl }
        guard recordedDemoSteps.count < maxRecordedDemoSteps else { return }
        recordedDemoSteps.append([
            "type": "navigate",
            "url": safeUrl,
        ])
        updateTeachChrome()
        emitTeachDemoUpdate(status: "recording")
    }

    fileprivate func handleTeachScriptMessage(_ message: WKScriptMessage) {
        guard isTeaching,
              message.name == "digbyTeach",
              message.frameInfo.isMainFrame,
              let raw = message.body as? [String: Any] else { return }
        let originHost = message.frameInfo.securityOrigin.host
        let sourceHost = originHost.isEmpty ? (message.webView?.url?.host ?? webView.url?.host ?? currentURL?.host ?? "site") : originHost
        let host = sourceHost.lowercased()
        guard let step = Self.sanitizeDemoStep(raw, currentHost: host) else { return }

        // Coalesce repeated edits on the exact same fill selector so typing updates in place.
        if let stepType = step["type"] as? String,
           stepType == "fill",
           let sel = step["selector"] as? String, !sel.isEmpty,
           let last = recordedDemoSteps.last,
           (last["type"] as? String) == "fill",
           (last["selector"] as? String) == sel {
            recordedDemoSteps[recordedDemoSteps.count - 1] = step
        } else {
            guard recordedDemoSteps.count < maxRecordedDemoSteps else { return }
            recordedDemoSteps.append(step)
        }
        updateTeachChrome()
        emitTeachDemoUpdate(status: "recording")
    }

    private func injectTeachRecorderScript(into targetWebView: WKWebView) {
        guard isTeaching else { return }
        let js = """
        (function() {
          if (window.__digbyTeachInstalled) {
            window.__digbyTeachActive = true;
            return;
          }
          window.__digbyTeachInstalled = true;
          window.__digbyTeachActive = true;

          const SECRET_TYPE_RE = /^(password|hidden)$/i;
          const SECRET_AUTOCOMPLETE_RE = /(password|one-time-code|cc-|card|cvv|cvc|csc|otp|totp)/i;
          const SECRET_HINT_RE = /(pass(word|wd|code|phrase)|(^|[_.\\-#\\s])(pwd|pin)($|[_.\\-\\s\\[])|pin[-_ ]?code|\\b(otp|totp|mfa|2fa|cv[vc]\\d?|csc|ssn|sin|iban|pan|bearer|token|secret|credential)\\b|one[-_ ]?time[-_ ]?(code|pass)|verification[-_ ]?code|security[-_ ]?code|auth(entication)?[-_ ]?code|(credit|debit|payment)?[-_ ]?card[-_ ]?(num|no|code|sec)|cc[-_ ]?(num|csc|cvv|cvc|exp)|social[-_ ]?(security|insurance)|api[-_ ]?key|private[-_ ]?key|client[-_ ]?secret|routing[-_ ]?number|account[-_ ]?number)/i;
          const SECRET_VALUE_RE = /(\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b|\\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{16,}\\b|\\b(AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\\b|\\b(ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\\b|\\bgithub_pat_[A-Za-z0-9_]{20,}\\b|\\bBearer\\s+[A-Za-z0-9._~+\\/=-]{12,}|^\\s*\\d{3}[-\\s]\\d{2}[-\\s]\\d{4}\\s*$|^\\s*\\d{3}[-\\s]\\d{3}[-\\s]\\d{3}\\s*$|^\\s*(?:\\d{4}[-\\s]){3}\\d{3,4}\\s*$|^\\s*3[47]\\d{2}[-\\s]?\\d{6}[-\\s]?\\d{5}\\s*$)/i;

          const cleanText = (s, max) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);

          const passesLuhn = (digits) => {
            if (!/^\\d{13,19}$/.test(digits)) return false;
            let sum = 0;
            let dbl = false;
            for (let i = digits.length - 1; i >= 0; i--) {
              let d = digits.charCodeAt(i) - 48;
              if (dbl) { d *= 2; if (d > 9) d -= 9; }
              sum += d;
              dbl = !dbl;
            }
            return sum % 10 === 0;
          };

          const valueLooksSecret = (val) => {
            const v = String(val || '').trim();
            if (!v) return false;
            if (SECRET_VALUE_RE.test(v)) return true;
            if (/^[\\d\\s-]+$/.test(v)) {
              const digits = v.replace(/[\\s-]/g, '');
              if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) return true;
            }
            return false;
          };

          const labelFor = (el) => {
            if (!el) return '';
            let lbl = el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title'));
            if (!lbl && el.id) {
              const assoc = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
              if (assoc) lbl = assoc.innerText;
            }
            if (!lbl && el.closest) {
              const wrap = el.closest('label');
              if (wrap) lbl = wrap.innerText;
            }
            if (!lbl && el.tagName && !/^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName)) {
              lbl = el.innerText;
            }
            if (!lbl && el.getAttribute) lbl = el.getAttribute('name');
            return cleanText(lbl, 120);
          };

          const selectorFor = (el) => {
            if (!el || !el.tagName) return '';
            const tag = el.tagName.toLowerCase();
            if (el.id && !/^\\d/.test(el.id) && el.id.length < 80) return '#' + CSS.escape(el.id);
            const tid = el.getAttribute && el.getAttribute('data-testid');
            if (tid && tid.length < 80) return '[data-testid="' + tid.replace(/"/g, '\\\\"') + '"]';
            const nm = el.getAttribute && el.getAttribute('name');
            if (nm && nm.length < 80) return tag + '[name="' + nm.replace(/"/g, '\\\\"') + '"]';
            const aria = el.getAttribute && el.getAttribute('aria-label');
            if (aria && aria.length < 80) return tag + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
            if (tag === 'input' && el.type) return 'input[type="' + String(el.type).toLowerCase() + '"]';
            const cls = (typeof el.className === 'string' ? el.className : '')
              .split(/\\s+/).filter((c) => c && c.length < 32 && !/[:\\[\\]]/.test(c)).slice(0, 2);
            return cls.length ? (tag + '.' + cls.join('.')) : tag;
          };

          const isSecretInput = (el, sel, lbl, rawVal) => {
            const ft = String((el && el.type) || '').toLowerCase();
            if (SECRET_TYPE_RE.test(ft)) return true;
            const ac = String((el && el.getAttribute && el.getAttribute('autocomplete')) || '');
            if (ac && SECRET_AUTOCOMPLETE_RE.test(ac)) return true;
            const hints = [sel, lbl, el && el.name, el && el.id, el && el.placeholder].filter(Boolean).join(' ');
            if (SECRET_HINT_RE.test(hints)) return true;
            if (rawVal && valueLooksSecret(rawVal)) return true;
            return false;
          };

          const postStep = (step) => {
            if (!window.__digbyTeachActive) return;
            try {
              if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.digbyTeach) {
                window.webkit.messageHandlers.digbyTeach.postMessage(step);
              }
            } catch (e) {}
          };

          document.addEventListener('click', (e) => {
            if (!window.__digbyTeachActive) return;
            const t = e.target && e.target.closest
              ? e.target.closest('a[href], button, input[type="submit"], input[type="button"], input[type="checkbox"], input[type="radio"], [role="button"], [role="link"], [role="tab"], summary')
              : null;
            if (!t) return;
            const sel = selectorFor(t);
            const lbl = labelFor(t) || cleanText(t.value || '', 80);
            postStep({ type: 'click', selector: sel, label: lbl });
          }, true);

          const captureField = (el) => {
            if (!window.__digbyTeachActive || !el || !el.tagName) return;
            const tag = el.tagName.toLowerCase();
            if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !el.isContentEditable) return;
            const ft = String(el.type || tag).toLowerCase();
            if (ft === 'submit' || ft === 'button' || ft === 'reset' || ft === 'file') return;
            const sel = selectorFor(el);
            const lbl = labelFor(el);
            const rawVal = el.isContentEditable ? String(el.textContent || '') : String(el.value || '');
            const host = (location.hostname || 'site').toLowerCase().replace(/[^a-z0-9.-]/g, '') || 'site';
            if (isSecretInput(el, sel, lbl, rawVal)) {
              // Redact locally BEFORE crossing the JS -> Swift bridge: plaintext secret never leaves the input.
              postStep({
                type: tag === 'select' ? 'select' : 'fill',
                selector: sel,
                label: lbl,
                fieldType: ft || 'password',
                isSecret: true,
                redacted: true,
                value: '{{saved_login:' + host + '}}'
              });
              return;
            }
            const safeVal = cleanText(rawVal, 320);
            if (!safeVal) return;
            postStep({
              type: tag === 'select' ? 'select' : 'fill',
              selector: sel,
              label: lbl,
              fieldType: ft,
              isSecret: false,
              redacted: false,
              value: safeVal
            });
          };

          document.addEventListener('change', (e) => captureField(e.target), true);
          document.addEventListener('blur', (e) => captureField(e.target), true);

          document.addEventListener('submit', (e) => {
            if (!window.__digbyTeachActive) return;
            const form = e.target;
            if (!form || !form.tagName) return;
            const btn = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
            const sel = selectorFor(btn || form);
            const lbl = labelFor(btn || form) || 'Submit';
            postStep({ type: 'submit', selector: sel, label: lbl });
          }, true);
        })();
        """
        targetWebView.evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - Swift-side Defense-in-Depth Secret Scrubbing (G18)

    private static let secretFieldTypes: Set<String> = [
        "password", "passcode", "pin", "otp", "totp", "mfa", "2fa", "one-time-code",
        "cvv", "cvc", "csc", "card", "cc-number", "cc-csc", "cc-cvv", "cc-cvc",
        "cc-exp", "ssn", "sin", "secret", "token", "auth", "credential", "api-key", "hidden",
    ]

    private static let sensitiveQueryKeys: Set<String> = [
        "token", "access_token", "access-token", "refresh_token", "refresh-token",
        "id_token", "id-token", "api_key", "api-key", "apikey", "key", "secret",
        "client_secret", "client-secret", "password", "passwd", "pwd", "passcode",
        "otp", "totp", "code", "auth", "authorization", "session", "session_id",
        "session-id", "sig", "signature", "jwt", "bearer", "ssn", "sin", "cvv", "cvc", "card", "pin",
    ]

    private static let secretHintPattern = #"(?i)(pass(?:word|wd|code|phrase)|(?:^|[_\-.#\s])(?:pwd|pin)(?:$|[_\-.\s\[])|\b(?:otp|totp|mfa|2fa|cv[vc]\d?|csc|ssn|sin|iban|pan|bearer|token|secret|credential)\b|one[-_ ]?time[-_ ]?(?:code|pass)|(?:verification|security|auth(?:entication)?)[-_ ]?code|(?:credit|debit|payment)?[-_ ]?card[-_ ]?(?:num|no|code|sec)|cc[-_ ]?(?:num|csc|cvv|cvc|exp)|social[-_ ]?(?:security|insurance)|api[-_ ]?key|private[-_ ]?key|client[-_ ]?secret|routing[-_ ]?number|account[-_ ]?number|type\s*=\s*['"]?password['"]?)"#

    private static let secretValuePattern = #"(?i)(\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b|\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b|\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{12,}|^\s*\d{3}[-\s]\d{2}[-\s]\d{4}\s*$|^\s*\d{3}[-\s]\d{3}[-\s]\d{3}\s*$|^\s*(?:\d{4}[-\s]){3}\d{3,4}\s*$|^\s*3[47]\d{2}[-\s]?\d{6}[-\s]?\d{5}\s*$)"#

    private static func passesLuhn(_ digits: String) -> Bool {
        guard digits.count >= 13 && digits.count <= 19,
              digits.allSatisfy({ $0 >= "0" && $0 <= "9" }) else { return false }
        var sum = 0
        var shouldDouble = false
        for ch in digits.reversed() {
            var d = Int(ch.asciiValue! - 48)
            if shouldDouble {
                d *= 2
                if d > 9 { d -= 9 }
            }
            sum += d
            shouldDouble.toggle()
        }
        return sum % 10 == 0
    }

    private static func valueLooksLikeSecret(_ raw: String) -> Bool {
        let val = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !val.isEmpty else { return false }
        if val.range(of: secretValuePattern, options: .regularExpression) != nil {
            return true
        }
        let digitsAndSep = val.allSatisfy { ($0 >= "0" && $0 <= "9") || $0 == " " || $0 == "-" }
        if digitsAndSep {
            let digits = val.filter { $0 >= "0" && $0 <= "9" }
            if digits.count >= 13 && digits.count <= 19 && passesLuhn(digits) {
                return true
            }
        }
        return false
    }

    private static func savedLoginMarker(for host: String) -> String {
        let safe = host.lowercased().filter {
            ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") || $0 == "." || $0 == "-"
        }
        return "{{saved_login:\(safe.isEmpty ? "site" : safe)}}"
    }

    private static func scrubUrlForDemo(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = comps.host?.lowercased(), !host.isEmpty else {
            return ""
        }
        comps.user = nil
        comps.password = nil
        let marker = savedLoginMarker(for: host)
        if let items = comps.queryItems {
            comps.queryItems = items.map { item in
                let k = item.name.lowercased()
                let v = item.value ?? ""
                if sensitiveQueryKeys.contains(k) || valueLooksLikeSecret(v) {
                    return URLQueryItem(name: item.name, value: marker)
                }
                return item
            }
        }
        if let frag = comps.fragment,
           (frag.range(of: secretHintPattern, options: .regularExpression) != nil || valueLooksLikeSecret(frag)) {
            comps.fragment = nil
        }
        return String((comps.string ?? trimmed).prefix(2048))
    }

    private static func sanitizeDemoStep(_ raw: [String: Any], currentHost: String) -> [String: Any]? {
        guard let rawType = (raw["type"] as? String)?.lowercased(),
              ["navigate", "click", "fill", "select", "wait", "submit"].contains(rawType) else {
            return nil
        }
        var out: [String: Any] = ["type": rawType]
        let selector = String(((raw["selector"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(240))
        let label = String(((raw["label"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(160))
        let fieldType = String(((raw["fieldType"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased().prefix(64))

        if !selector.isEmpty { out["selector"] = selector }
        if !label.isEmpty { out["label"] = label }
        if !fieldType.isEmpty { out["fieldType"] = fieldType }

        if rawType == "navigate" {
            let safeUrl = scrubUrlForDemo((raw["url"] as? String) ?? "")
            guard !safeUrl.isEmpty else { return nil }
            out["url"] = safeUrl
            return out
        }

        if rawType == "fill" || rawType == "select" {
            let rawVal = (raw["value"] as? String) ?? ""
            let flaggedSecret = (raw["isSecret"] as? Bool) == true
                || (raw["redacted"] as? Bool) == true
                || secretFieldTypes.contains(fieldType)
                || selector.range(of: secretHintPattern, options: .regularExpression) != nil
                || label.range(of: secretHintPattern, options: .regularExpression) != nil
                || valueLooksLikeSecret(rawVal)

            if flaggedSecret {
                out["isSecret"] = true
                out["redacted"] = true
                out["value"] = savedLoginMarker(for: currentHost)
            } else {
                out["isSecret"] = false
                out["redacted"] = false
                let cleaned = String(rawVal.trimmingCharacters(in: .whitespacesAndNewlines).prefix(320))
                if !cleaned.isEmpty { out["value"] = cleaned }
            }
        }
        return out
    }

    // MARK: - Agent Automation API (Multi-Tab Aware)

    private func resolveTargetTab(from action: [String: Any]) -> (tab: SidebarTab, index: Int)? {
        if let tabId = action["tabId"] as? String, !tabId.isEmpty {
            if let idx = tabs.firstIndex(where: { $0.id == tabId }) {
                return (tabs[idx], idx)
            }
            return nil
        }
        if let num = action["tabIndex"] as? NSNumber {
            let idx = num.intValue
            if tabs.indices.contains(idx) {
                return (tabs[idx], idx)
            }
            return nil
        }
        let tab = activeTab
        return (tab, activeTabIndex)
    }

    private func enrichResult(_ base: [String: Any], tab: SidebarTab? = nil) -> [String: Any] {
        var r = base
        if let tab = tab, r["url"] == nil {
            r["url"] = tab.resolvedURLString
        }
        if let tab = tab, r["title"] == nil {
            r["title"] = tab.displayTitle
        }
        r["tabs"] = tabsPayload()
        r["activeTabIndex"] = activeTabIndex
        return r
    }

    /// Execute one driver-agnostic browser action against any live tab's WKWebView.
    /// Always invokes `completion` on the main queue with `{ ok, result?, error? }`.
    func executeAgentAction(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                completion(["ok": false, "error": "Sidebar browser is closed."])
                return
            }
            let name = (action["name"] as? String) ?? ""
            switch name {
            case "list_tabs", "tabs":
                completion([
                    "ok": true,
                    "result": self.enrichResult([
                        "content": self.formattedTabsSummary(),
                    ], tab: self.activeTab),
                ])
            case "new_tab":
                self.agentNewTab(action, completion: completion)
            case "switch_tab":
                self.agentSwitchTab(action, completion: completion)
            case "close_tab":
                self.agentCloseTab(action, completion: completion)
            case "navigate":
                self.agentNavigate(action, completion: completion)
            case "get_content", "extract":
                guard let resolved = self.resolveTargetTab(from: action) else {
                    completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
                    return
                }
                let defaultFmt = (name == "extract") ? "text" : "snapshot"
                let format = (action["format"] as? String) ?? defaultFmt
                self.extractPageContent(on: resolved.tab, format: format, completion: completion)
            case "click":
                self.agentClick(action, completion: completion)
            case "type":
                self.agentType(action, completion: completion)
            case "select_option":
                self.agentSelectOption(action, completion: completion)
            case "press_key":
                self.agentPressKey(action, completion: completion)
            case "wait":
                self.agentWait(action, completion: completion)
            case "scroll":
                self.agentScroll(action, completion: completion)
            case "screenshot":
                guard let resolved = self.resolveTargetTab(from: action) else {
                    completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
                    return
                }
                if resolved.index != self.activeTabIndex {
                    _ = self.selectTab(at: resolved.index)
                }
                let quality = (action["quality"] as? NSNumber)?.doubleValue ?? 68.0
                self.agentScreenshot(on: resolved.tab, quality: quality, completion: completion)
            case "download":
                self.agentDownload(action, completion: completion)
            case "ping":
                guard let resolved = self.resolveTargetTab(from: action) else {
                    completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
                    return
                }
                self.agentPing(on: resolved.tab, completion: completion)
            case "restart":
                guard let resolved = self.resolveTargetTab(from: action) else {
                    completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
                    return
                }
                self.restartWebView(for: resolved.tab, completion: completion)
            case "set_agent_status":
                let mode = (action["mode"] as? String) ?? "idle"
                let runId = action["runId"] as? String
                let reason = action["reason"] as? String
                let tabIndex = (action["tabIndex"] as? NSNumber)?.intValue
                self.setAgentStatus(mode: mode, runId: runId, reason: reason, tabIndex: tabIndex)
                completion(["ok": true, "result": self.enrichResult([:], tab: self.activeTab)])
            default:
                completion(["ok": false, "error": "Unsupported sidebar browser action: \(name)"])
            }
        }
    }

    private func validateHttpURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let normalized = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard let url = URL(string: normalized),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return nil
        }
        return url
    }

    private func agentNewTab(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        let activate = (action["activate"] as? Bool) ?? true
        let rawUrl = (action["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var targetUrl: URL? = nil
        if !rawUrl.isEmpty {
            guard let u = validateHttpURL(rawUrl) else {
                completion(["ok": false, "error": "Only http:// and https:// URLs are allowed."])
                return
            }
            targetUrl = u
        }

        let idx = newTab(url: nil, activate: activate, focusBar: false)
        guard tabs.indices.contains(idx) else {
            completion(["ok": false, "error": "Could not open a new tab."])
            return
        }
        let tab = tabs[idx]

        guard let url = targetUrl else {
            completion([
                "ok": true,
                "result": enrichResult([
                    "content": "Opened new tab [\(idx)].\n" + formattedTabsSummary(),
                ], tab: tab),
            ])
            return
        }

        finishPendingNav(on: tab, error: nil)
        waitForNextNavigation(on: tab, timeoutSec: 18.0) { [weak self, weak tab] err in
            guard let self = self, let tab = tab else { return }
            if let err = err {
                if !tab.isBlank {
                    self.extractPageContent(on: tab, format: "snapshot", completion: completion)
                } else {
                    completion(["ok": false, "error": "Navigation failed: \(err.localizedDescription)"])
                }
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self, weak tab] in
                guard let self = self, let tab = tab else { return }
                self.extractPageContent(on: tab, format: "snapshot", completion: completion)
            }
        }
        load(url: url, in: tab)
    }

    private func agentSwitchTab(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard let resolved = resolveTargetTab(from: action) else {
            completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
            return
        }
        _ = selectTab(at: resolved.index)
        let tab = resolved.tab
        if tab.isBlank {
            completion([
                "ok": true,
                "result": enrichResult([
                    "content": "Switched to blank tab [\(resolved.index)].\n" + formattedTabsSummary(),
                ], tab: tab),
            ])
            return
        }
        if tab.webView.isLoading {
            waitForNextNavigation(on: tab, timeoutSec: 8.0) { [weak self, weak tab] _ in
                guard let self = self, let tab = tab else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self, weak tab] in
                    guard let self = self, let tab = tab else { return }
                    self.extractPageContent(on: tab, format: "snapshot", completion: completion)
                }
            }
        } else {
            extractPageContent(on: tab, format: "snapshot", completion: completion)
        }
    }

    private func agentCloseTab(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard let resolved = resolveTargetTab(from: action) else {
            completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
            return
        }
        _ = closeTab(at: resolved.index, allowCloseSidebar: false)
        completion([
            "ok": true,
            "result": enrichResult([
                "content": "Closed tab [\(resolved.index)].\n" + formattedTabsSummary(),
            ], tab: activeTab),
        ])
    }

    private func agentNavigate(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard let raw = (action["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            completion(["ok": false, "error": "Missing URL for navigate."])
            return
        }
        guard let url = validateHttpURL(raw) else {
            completion(["ok": false, "error": "Only http:// and https:// URLs are allowed."])
            return
        }
        if (action["newTab"] as? Bool) == true {
            var nt = action
            nt["url"] = url.absoluteString
            agentNewTab(nt, completion: completion)
            return
        }
        guard let resolved = resolveTargetTab(from: action) else {
            completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
            return
        }
        if resolved.index != activeTabIndex && (action["background"] as? Bool) != true {
            _ = selectTab(at: resolved.index)
        }
        let tab = resolved.tab

        // Cancel any previous waiter cleanly.
        finishPendingNav(on: tab, error: nil)

        waitForNextNavigation(on: tab, timeoutSec: 18.0) { [weak self, weak tab] err in
            guard let self = self, let tab = tab else { return }
            if let err = err {
                // If page partially loaded (e.g. a subresource or slow tracker timed out),
                // still attempt to read what is rendered rather than failing blindly.
                if let current = tab.webView.url?.absoluteString, !current.isEmpty, current != "about:blank" {
                    self.extractPageContent(on: tab, format: "snapshot", completion: completion)
                } else {
                    completion(["ok": false, "error": "Navigation failed: \(err.localizedDescription)"])
                }
                return
            }
            // Brief settle for client-side SPA hydration.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self, weak tab] in
                guard let self = self, let tab = tab else { return }
                self.extractPageContent(on: tab, format: "snapshot", completion: completion)
            }
        }
        load(url: url, in: tab)
    }

    private func waitForNextNavigation(on tab: SidebarTab, timeoutSec: TimeInterval, handler: @escaping (Error?) -> Void) {
        // Resolve any earlier pending navigation before replacing it so a
        // previous agent command is never left unanswered.
        if tab.pendingNavCompletion != nil {
            finishPendingNav(
                on: tab,
                error: NSError(
                    domain: "DigbySidebarBrowser",
                    code: -999,
                    userInfo: [NSLocalizedDescriptionKey: "Navigation superseded by a newer request"]
                )
            )
        }
        tab.pendingNavTimeout?.cancel()
        tab.pendingNavCompletion = handler
        let item = DispatchWorkItem { [weak self, weak tab] in
            guard let self = self, let tab = tab else { return }
            self.finishPendingNav(on: tab, error: NSError(domain: "DigbySidebarBrowser", code: -1001, userInfo: [NSLocalizedDescriptionKey: "Page load timed out"]))
        }
        tab.pendingNavTimeout = item
        DispatchQueue.main.asyncAfter(deadline: .now() + timeoutSec, execute: item)
    }

    private func finishPendingNav(on tab: SidebarTab, error: Error?) {
        tab.pendingNavTimeout?.cancel()
        tab.pendingNavTimeout = nil
        if let cb = tab.pendingNavCompletion {
            tab.pendingNavCompletion = nil
            cb(error)
        }
    }

    /// Shared deep-DOM traversal JS helpers injected into sidebar agent commands:
    /// walks Light DOM + open Shadow DOM + accessible same-origin iframes so
    /// enterprise onboarding/SaaS forms (Web Components, Salesforce LWC, Workday,
    /// Marketo, etc.) are fully visible and interactive inside WKWebView.
    private static let deepDomHelpersJS = """
      const shortText = (s, max) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
      const collectRoots = (root, out, seen, crossOrigin) => {
        if (!root || seen.has(root)) return;
        seen.add(root);
        out.push(root);
        let nodes = [];
        try { nodes = root.querySelectorAll('*'); } catch (e) { return; }
        for (const el of nodes) {
          if (el.shadowRoot) collectRoots(el.shadowRoot, out, seen, crossOrigin);
          const tag = el.tagName ? el.tagName.toLowerCase() : '';
          if (tag === 'iframe' || tag === 'frame') {
            try {
              const doc = el.contentDocument || (el.contentWindow && el.contentWindow.document);
              if (doc && doc.documentElement) collectRoots(doc, out, seen, crossOrigin);
            } catch (e) {
              const src = el.getAttribute('src') || '';
              const lbl = el.getAttribute('title') || el.getAttribute('name') || src.slice(0, 80);
              if (lbl && crossOrigin) crossOrigin.push(lbl);
            }
          }
        }
      };
      const isVisible = (el) => {
        if (!el || !el.getBoundingClientRect) return false;
        const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        const s = win.getComputedStyle(el);
        if (!s || s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      };
      const isActionableVisible = (el) => {
        if (isVisible(el)) return true;
        const tag = el.tagName ? el.tagName.toLowerCase() : '';
        const t = (el.type || '').toLowerCase();
        if (tag === 'input' && (t === 'checkbox' || t === 'radio')) {
          const lbls = el.labels ? Array.from(el.labels) : [];
          if (lbls.some((l) => isVisible(l))) return true;
        }
        return false;
      };
      const resolveLabel = (el, root) => {
        const doc = el.ownerDocument || document;
        const ariaLabel = el.getAttribute('aria-label');
        if (ariaLabel) return shortText(ariaLabel, 90);
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          const parts = labelledBy.split(/\\s+/).map((id) => {
            const t = (root && root.getElementById ? root.getElementById(id) : null) || doc.getElementById(id);
            return t ? (t.innerText || t.textContent || '') : '';
          }).filter(Boolean);
          if (parts.length) return shortText(parts.join(' '), 90);
        }
        if (el.id) {
          try {
            const esc = CSS.escape(el.id);
            const l = (root && root.querySelector && root.querySelector('label[for="' + esc + '"]')) || doc.querySelector('label[for="' + esc + '"]');
            if (l) return shortText(l.innerText || l.textContent, 90);
          } catch (e) {}
        }
        const wrap = el.closest ? el.closest('label') : null;
        if (wrap) {
          const txt = shortText(wrap.innerText || wrap.textContent, 90);
          if (txt) return txt;
        }
        return shortText(
          el.getAttribute('placeholder') ||
          el.innerText ||
          el.getAttribute('title') ||
          el.getAttribute('name') ||
          ((el.tagName && el.tagName.toLowerCase() === 'input' && (el.type === 'submit' || el.type === 'button')) ? el.value : ''),
          90
        );
      };
      const querySelectorDeep = (roots, cssSel) => {
        for (const r of roots) {
          try {
            const found = r.querySelector(cssSel);
            if (found) return found;
          } catch (e) {}
        }
        return null;
      };
      const querySelectorAllDeep = (roots, cssSel) => {
        const out = [];
        const seen = new Set();
        for (const r of roots) {
          let list = [];
          try { list = Array.from(r.querySelectorAll(cssSel)); } catch (e) { continue; }
          for (const el of list) {
            if (!seen.has(el)) { seen.add(el); out.push({ el, root: r }); }
          }
        }
        return out;
      };
      const dispatchPointerClick = (el) => {
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
        if (typeof el.focus === 'function') el.focus();
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        const pOpts = { bubbles: true, cancelable: true, view: win, clientX: cx, clientY: cy, pointerId: 1, pointerType: 'mouse', isPrimary: true };
        const mOpts = { bubbles: true, cancelable: true, view: win, clientX: cx, clientY: cy };
        try {
          el.dispatchEvent(new PointerEvent('pointerdown', pOpts));
          el.dispatchEvent(new MouseEvent('mousedown', mOpts));
          el.dispatchEvent(new PointerEvent('pointerup', pOpts));
          el.dispatchEvent(new MouseEvent('mouseup', mOpts));
        } catch (e) {}
        el.click();
      };
      const selectNativeOption = (el, wantVal, wantLbl, wantIdx) => {
        const options = Array.from(el.options || []);
        if (!options.length) return { ok: false, error: 'Select dropdown has no options.' };
        let chosen = null;
        if (typeof wantIdx === 'number' && wantIdx >= 0 && wantIdx < options.length) {
          chosen = options[wantIdx];
        }
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        if (!chosen && wantVal) {
          chosen = options.find((o) => o.value === wantVal) || options.find((o) => norm(o.value) === norm(wantVal));
        }
        const lbl = wantLbl || wantVal;
        if (!chosen && lbl) {
          chosen = options.find((o) => norm(o.text || o.label) === norm(lbl))
            || options.find((o) => norm(o.text || o.label).includes(norm(lbl)));
        }
        if (!chosen) {
          const sample = options.slice(0, 12).map((o) => (o.text || o.value || '').trim()).join(', ');
          return { ok: false, error: 'Option "' + (lbl || wantVal) + '" not found. Available: ' + sample };
        }
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
        el.focus();
        const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
        if (desc && desc.set) desc.set.call(el, chosen.value);
        else el.value = chosen.value;
        chosen.selected = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
        return { ok: true, selected: (chosen.text || chosen.value || '').trim(), url: location.href };
      };
    """

    private func extractPageContent(on tab: SidebarTab, format: String, completion: @escaping ([String: Any]) -> Void) {
        let fmtLiteral = Self.jsStringLiteral(format)
        let js = """
        (function(fmt) {
          \(Self.deepDomHelpersJS)
          const url = location.href || '';
          const title = document.title || '';

          if (fmt === 'html') {
            const raw = document.documentElement ? document.documentElement.outerHTML : '';
            const truncated = raw.length > 10000;
            return JSON.stringify({ url, title, content: raw.slice(0, 10000), truncated });
          }

          const roots = [];
          const crossOriginFrames = [];
          collectRoots(document, roots, new Set(), crossOriginFrames);

          const links = [];
          const seenHref = new Set();
          for (const item of querySelectorAllDeep(roots, 'a[href]')) {
            const a = item.el;
            if (links.length >= 50 || !isVisible(a)) continue;
            const href = a.href || '';
            if (!/^https?:/i.test(href) || seenHref.has(href)) continue;
            const text = shortText(a.innerText || a.getAttribute('aria-label') || a.title, 100);
            if (!text) continue;
            seenHref.add(href);
            links.push({ text, href });
          }

          const bodyText = shortText((document.body && document.body.innerText) ? document.body.innerText : '', 6500);

          if (fmt === 'text') {
            const full = (title ? ('Title: ' + title + '\\n\\n') : '') + bodyText;
            return JSON.stringify({ url, title, content: full.slice(0, 8000), truncated: full.length > 8000, links });
          }

          // Snapshot mode: two-pass form-first indexing across Light DOM + open Shadow DOM + same-origin iframes.
          for (const r of roots) {
            try { r.querySelectorAll('[data-digby-ref]').forEach((el) => el.removeAttribute('data-digby-ref')); } catch (e) {}
          }
          const formSel = 'input, textarea, select, button, [role="button"], [role="textbox"], [role="combobox"], [role="listbox"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [contenteditable="true"]';
          const linkSel = 'a[href], [role="link"]';
          const seenEl = new Set();
          const ordered = [];
          for (const sel of [formSel, linkSel]) {
            for (const item of querySelectorAllDeep(roots, sel)) {
              if (seenEl.has(item.el)) continue;
              seenEl.add(item.el);
              ordered.push(item);
            }
          }

          const elems = [];
          let idx = 0;
          for (const item of ordered) {
            if (idx >= 200) break;
            const el = item.el;
            const tag = el.tagName ? el.tagName.toLowerCase() : '';
            if (tag === 'input' && (el.type || '').toLowerCase() === 'hidden') continue;
            if (!isActionableVisible(el)) continue;
            idx += 1;
            const ref = 'e' + idx;
            try { el.setAttribute('data-digby-ref', ref); } catch (e) {}
            const type = tag === 'input' ? (el.type || 'text').toLowerCase() : '';
            const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? ('input[' + type + ']') : tag);
            const label = resolveLabel(el, item.root);
            const flags = [];
            if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
              flags.push(el.checked ? 'checked' : 'unchecked');
            } else if (el.hasAttribute('aria-checked')) {
              flags.push(el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
            }
            if (el.required || el.getAttribute('aria-required') === 'true') flags.push('required');
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
            if (el.getAttribute('aria-invalid') === 'true') flags.push('invalid');
            const exp = el.getAttribute('aria-expanded');
            if (exp === 'true' || exp === 'false') flags.push(exp === 'true' ? 'expanded' : 'collapsed');
            const isPwd = tag === 'input' && type === 'password';
            let valHint = '';
            if (!isPwd) {
              if (tag === 'select') {
                const opts = Array.from(el.options || []).slice(0, 20).map((o) => {
                  const t = shortText(o.text || o.label || o.value, 36);
                  return (o.selected ? '*' : '') + t;
                });
                const extra = (el.options && el.options.length > 20) ? (' (+' + (el.options.length - 20) + ' more)') : '';
                if (opts.length) valHint = ' options=[' + opts.join(' | ') + ']' + extra;
              } else if ((tag === 'input' && !['checkbox', 'radio', 'submit', 'button', 'reset'].includes(type)) || tag === 'textarea') {
                if (el.value) valHint = ' value="' + shortText(el.value, 50) + '"';
              } else if (el.isContentEditable) {
                const cv = shortText(el.innerText || el.textContent, 50);
                if (cv) valHint = ' value="' + cv + '"';
              }
            }
            const idHint = el.id ? (' #' + el.id) : '';
            const hrefHint = (tag === 'a' && el.href && /^https?:/i.test(el.href)) ? (' -> ' + el.href.slice(0, 110)) : '';
            const flagHint = flags.length ? (' [' + flags.join(',') + ']') : '';
            elems.push('[' + ref + '] ' + role + (label ? (' "' + label + '"') : '') + idHint + flagHint + valHint + hrefHint);
          }

          const alerts = [];
          const dialogs = [];
          for (const item of querySelectorAllDeep(roots, '[role="alert"], [aria-live="assertive"]')) {
            if (alerts.length < 6 && isVisible(item.el)) {
              const t = shortText(item.el.innerText || item.el.textContent, 160);
              if (t && !alerts.includes(t)) alerts.push(t);
            }
          }
          for (const item of querySelectorAllDeep(roots, '[role="dialog"], [aria-modal="true"], dialog[open]')) {
            if (dialogs.length < 4 && isVisible(item.el)) {
              const h = item.el.querySelector('h1, h2, h3, [role="heading"]');
              const t = shortText((h && h.innerText) || item.el.getAttribute('aria-label') || '', 100);
              if (t && !dialogs.includes(t)) dialogs.push(t);
            }
          }

          const sections = [];
          if (title) sections.push('Title: ' + title);
          if (dialogs.length) sections.push('Active dialogs:\\n' + dialogs.map((d) => '- ' + d).join('\\n'));
          if (alerts.length) sections.push('Validation/alerts:\\n' + alerts.map((a) => '! ' + a).join('\\n'));
          if (elems.length) sections.push('Interactive elements:\\n' + elems.join('\\n'));
          if (crossOriginFrames.length) sections.push('Cross-origin iframes (request_takeover if form controls are inside):\\n' + crossOriginFrames.slice(0, 6).map((f) => '- ' + f).join('\\n'));
          if (bodyText) sections.push('Page text:\\n' + bodyText);
          const combined = sections.join('\\n\\n');
          return JSON.stringify({
            url,
            title,
            content: combined.slice(0, 12000),
            truncated: combined.length > 12000,
            links
          });
        })(\(fmtLiteral));
        """
        tab.webView.evaluateJavaScript(js) { [weak self, weak tab] value, error in
            guard let self = self, let tab = tab else { return }
            if let error = error {
                completion(["ok": false, "error": "Could not read page content: \(error.localizedDescription)"])
                return
            }
            guard let jsonStr = value as? String,
                  let data = jsonStr.data(using: .utf8),
                  let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                completion([
                    "ok": true,
                    "result": self.enrichResult(["content": ""], tab: tab),
                ])
                return
            }
            completion(["ok": true, "result": self.enrichResult(parsed, tab: tab)])
        }
    }

    private func agentClick(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard let resolved = resolveTargetTab(from: action) else {
            completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
            return
        }
        if resolved.index != activeTabIndex && (action["background"] as? Bool) != true {
            _ = selectTab(at: resolved.index)
        }
        let tab = resolved.tab

        let ref = (action["ref"] as? String) ?? ""
        let selector = (action["selector"] as? String) ?? ""
        let elementHint = (action["element"] as? String) ?? ""
        if ref.isEmpty && selector.isEmpty && elementHint.isEmpty {
            completion(["ok": false, "error": "click requires a ref or selector."])
            return
        }

        let js = """
        (function(ref, sel, hint) {
          \(Self.deepDomHelpersJS)
          const roots = [];
          collectRoots(document, roots, new Set(), null);
          let el = null;
          if (ref) {
            el = querySelectorDeep(roots, '[data-digby-ref="' + CSS.escape(ref) + '"]');
          }
          if (!el && sel) {
            el = querySelectorDeep(roots, sel);
          }
          const needle = (sel || hint || '').trim().toLowerCase();
          if (!el && needle) {
            const candidates = querySelectorAllDeep(roots, 'a, button, input[type="submit"], input[type="button"], input[type="checkbox"], input[type="radio"], [role="button"], [role="link"], [role="tab"], [role="option"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], label, [data-digby-ref]');
            const exact = candidates.find((item) => {
              if (!isActionableVisible(item.el)) return false;
              const txt = resolveLabel(item.el, item.root).toLowerCase();
              return txt === needle;
            });
            const partial = exact || candidates.find((item) => {
              if (!isActionableVisible(item.el)) return false;
              const txt = resolveLabel(item.el, item.root).toLowerCase();
              return txt.includes(needle);
            });
            el = partial ? partial.el : null;
          }
          if (!el) return JSON.stringify({ ok: false, error: 'Element not found for ' + (ref || sel || hint) });
          // If a checkbox/radio is visually hidden behind a custom styled <label>, click its visible label.
          let target = el;
          const tag = el.tagName ? el.tagName.toLowerCase() : '';
          if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio') && !isVisible(el)) {
            const visLabel = el.labels ? Array.from(el.labels).find((l) => isVisible(l)) : null;
            if (visLabel) target = visLabel;
          }
          dispatchPointerClick(target);
          return JSON.stringify({ ok: true, tag, url: location.href });
        })(\(Self.jsStringLiteral(ref)), \(Self.jsStringLiteral(selector)), \(Self.jsStringLiteral(elementHint)));
        """

        tab.webView.evaluateJavaScript(js) { [weak self, weak tab] value, error in
            guard let self = self, let tab = tab else { return }
            if let error = error {
                completion(["ok": false, "error": "Click failed: \(error.localizedDescription)"])
                return
            }
            if let jsonStr = value as? String,
               let data = jsonStr.data(using: .utf8),
               let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               (parsed["ok"] as? Bool) == false {
                completion(["ok": false, "error": (parsed["error"] as? String) ?? "Element not found."])
                return
            }
            // If clicking opened a new tab (target="_blank" / OAuth popup), observe the active tab.
            self.waitForPossibleNavigationAndExtract(on: self.activeTab, fallbackTab: tab, completion: completion)
        }
    }

    private func agentType(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard let resolved = resolveTargetTab(from: action) else {
            completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
            return
        }
        if resolved.index != activeTabIndex && (action["background"] as? Bool) != true {
            _ = selectTab(at: resolved.index)
        }
        let tab = resolved.tab

        let ref = (action["ref"] as? String) ?? ""
        let selector = (action["selector"] as? String) ?? ""
        let elementHint = (action["element"] as? String) ?? ""
        let text = (action["text"] as? String) ?? ""
        let clear = (action["clear"] as? Bool) ?? true
        let submit = (action["submit"] as? Bool) ?? false

        let js = """
        (function(ref, sel, hint, text, clear, submit) {
          \(Self.deepDomHelpersJS)
          const roots = [];
          collectRoots(document, roots, new Set(), null);
          let el = null;
          if (ref) {
            el = querySelectorDeep(roots, '[data-digby-ref="' + CSS.escape(ref) + '"]');
          }
          if (!el && sel) {
            el = querySelectorDeep(roots, sel);
          }
          const needle = (sel || hint || '').trim().toLowerCase();
          if (!el && needle) {
            const inputs = querySelectorAllDeep(roots, 'input, textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"]');
            const found = inputs.find((item) => {
              if (!isActionableVisible(item.el)) return false;
              const hay = [
                resolveLabel(item.el, item.root),
                item.el.getAttribute('aria-label'),
                item.el.getAttribute('placeholder'),
                item.el.name,
                item.el.id
              ].filter(Boolean).join(' ').toLowerCase();
              return hay.includes(needle);
            });
            el = found ? found.el : null;
          }
          if (!el && !ref && !sel && !hint && document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
            el = document.activeElement;
          }
          if (!el) return JSON.stringify({ ok: false, error: 'Input element not found for ' + (ref || sel || hint) });

          const tag = el.tagName ? el.tagName.toLowerCase() : '';
          if (tag === 'select') {
            return JSON.stringify(selectNativeOption(el, text, text, -1));
          }
          if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
            const wantChecked = !/^(false|0|no|off|unchecked)$/i.test(text.trim());
            if (el.checked !== wantChecked) dispatchPointerClick(el);
            return JSON.stringify({ ok: true, url: location.href });
          }

          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
          el.focus();

          const nextVal = clear ? text : ((el.isContentEditable ? (el.textContent || '') : (el.value || '')) + text);
          if (el.isContentEditable) {
            el.textContent = nextVal;
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const desc = Object.getOwnPropertyDescriptor(proto, 'value');
            if (desc && desc.set) desc.set.call(el, nextVal);
            else el.value = nextVal;
            try { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Unidentified', bubbles: true })); } catch (e) {}
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            try { el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Unidentified', bubbles: true })); } catch (e) {}
          }

          if (submit) {
            const kd = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
            const kp = new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
            const ku = new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true });
            el.dispatchEvent(kd);
            el.dispatchEvent(kp);
            el.dispatchEvent(ku);
            const form = el.form || (el.closest ? el.closest('form') : null);
            if (form) {
              if (typeof form.requestSubmit === 'function') {
                try { form.requestSubmit(); } catch (e) { form.submit(); }
              } else {
                form.submit();
              }
            }
          } else if (typeof el.blur === 'function') {
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          }
          return JSON.stringify({ ok: true, url: location.href });
        })(\(Self.jsStringLiteral(ref)), \(Self.jsStringLiteral(selector)), \(Self.jsStringLiteral(elementHint)), \(Self.jsStringLiteral(text)), \(clear ? "true" : "false"), \(submit ? "true" : "false"));
        """

        tab.webView.evaluateJavaScript(js) { [weak self, weak tab] value, error in
            guard let self = self, let tab = tab else { return }
            if let error = error {
                completion(["ok": false, "error": "Type failed: \(error.localizedDescription)"])
                return
            }
            if let jsonStr = value as? String,
               let data = jsonStr.data(using: .utf8),
               let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               (parsed["ok"] as? Bool) == false {
                completion(["ok": false, "error": (parsed["error"] as? String) ?? "Input not found."])
                return
            }
            if submit {
                self.waitForPossibleNavigationAndExtract(on: tab, fallbackTab: tab, completion: completion)
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self, weak tab] in
                    guard let self = self, let tab = tab else { return }
                    self.extractPageContent(on: tab, format: "snapshot", completion: completion)
                }
            }
        }
    }

    /// Select an option in a native <select> or custom ARIA combobox/dropdown
    /// across Light DOM, open Shadow DOM, and same-origin iframes.
    private func agentSelectOption(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard let resolved = resolveTargetTab(from: action) else {
            completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
            return
        }
        if resolved.index != activeTabIndex && (action["background"] as? Bool) != true {
            _ = selectTab(at: resolved.index)
        }
        let tab = resolved.tab

        let ref = (action["ref"] as? String) ?? ""
        let selector = (action["selector"] as? String) ?? ""
        let elementHint = (action["element"] as? String) ?? ""
        let value = (action["value"] as? String) ?? ""
        let label = (action["label"] as? String) ?? ""
        let index = (action["index"] as? NSNumber)?.intValue ?? -1
        if ref.isEmpty && selector.isEmpty && elementHint.isEmpty {
            completion(["ok": false, "error": "select_option requires a ref or selector."])
            return
        }
        if value.isEmpty && label.isEmpty && index < 0 {
            completion(["ok": false, "error": "select_option requires value, label, or index."])
            return
        }

        let js = """
        (function(ref, sel, hint, val, lbl, idx) {
          \(Self.deepDomHelpersJS)
          const roots = [];
          collectRoots(document, roots, new Set(), null);
          let el = null;
          if (ref) el = querySelectorDeep(roots, '[data-digby-ref="' + CSS.escape(ref) + '"]');
          if (!el && sel) el = querySelectorDeep(roots, sel);
          const needle = (sel || hint || '').trim().toLowerCase();
          if (!el && needle) {
            const cands = querySelectorAllDeep(roots, 'select, [role="combobox"], [role="listbox"], button[aria-haspopup], input[role="combobox"]');
            const found = cands.find((item) => isActionableVisible(item.el) && resolveLabel(item.el, item.root).toLowerCase().includes(needle));
            el = found ? found.el : null;
          }
          if (!el) return JSON.stringify({ ok: false, error: 'Dropdown element not found for ' + (ref || sel || hint) });
          if (el.tagName && el.tagName.toLowerCase() === 'select') {
            return JSON.stringify(selectNativeOption(el, val, lbl, idx));
          }
          // Custom ARIA combobox / dropdown: click trigger so popup mounts, then pick option on follow-up step.
          dispatchPointerClick(el);
          return JSON.stringify({ ok: true, needsOptionClick: true, url: location.href });
        })(\(Self.jsStringLiteral(ref)), \(Self.jsStringLiteral(selector)), \(Self.jsStringLiteral(elementHint)), \(Self.jsStringLiteral(value)), \(Self.jsStringLiteral(label)), \(index));
        """

        tab.webView.evaluateJavaScript(js) { [weak self, weak tab] rawValue, error in
            guard let self = self, let tab = tab else { return }
            if let error = error {
                completion(["ok": false, "error": "select_option failed: \(error.localizedDescription)"])
                return
            }
            guard let jsonStr = rawValue as? String,
                  let data = jsonStr.data(using: .utf8),
                  let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                self.extractPageContent(on: tab, format: "snapshot", completion: completion)
                return
            }
            if (parsed["ok"] as? Bool) == false {
                completion(["ok": false, "error": (parsed["error"] as? String) ?? "select_option failed."])
                return
            }
            if (parsed["needsOptionClick"] as? Bool) == true {
                let want = !label.isEmpty ? label : value
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { [weak self, weak tab] in
                    guard let self = self, let tab = tab else { return }
                    let pickJs = """
                    (function(want) {
                      \(Self.deepDomHelpersJS)
                      const roots = [];
                      collectRoots(document, roots, new Set(), null);
                      const target = want.trim().toLowerCase();
                      const opts = querySelectorAllDeep(roots, '[role="option"], [role="menuitem"], [role="radio"], li');
                      const exact = opts.find((item) => isVisible(item.el) && shortText(item.el.innerText || item.el.textContent, 100).toLowerCase() === target);
                      const partial = exact || opts.find((item) => isVisible(item.el) && shortText(item.el.innerText || item.el.textContent, 100).toLowerCase().includes(target));
                      if (!partial) return JSON.stringify({ ok: false, error: 'Opened dropdown but option "' + want + '" not found — inspect snapshot and click the option ref.' });
                      dispatchPointerClick(partial.el);
                      return JSON.stringify({ ok: true, selected: shortText(partial.el.innerText || partial.el.textContent, 80) });
                    })(\(Self.jsStringLiteral(want)));
                    """
                    tab.webView.evaluateJavaScript(pickJs) { [weak self, weak tab] pickRaw, pickErr in
                        guard let self = self, let tab = tab else { return }
                        if let pickErr = pickErr {
                            completion(["ok": false, "error": "Option click failed: \(pickErr.localizedDescription)"])
                            return
                        }
                        if let pStr = pickRaw as? String,
                           let pData = pStr.data(using: .utf8),
                           let pParsed = (try? JSONSerialization.jsonObject(with: pData)) as? [String: Any],
                           (pParsed["ok"] as? Bool) == false {
                            self.extractPageContent(on: tab, format: "snapshot") { snapRes in
                                var out = snapRes
                                out["ok"] = false
                                out["error"] = (pParsed["error"] as? String) ?? "Option not found."
                                completion(out)
                            }
                            return
                        }
                        self.waitForPossibleNavigationAndExtract(on: tab, fallbackTab: tab, completion: completion)
                    }
                }
                return
            }
            self.waitForPossibleNavigationAndExtract(on: tab, fallbackTab: tab, completion: completion)
        }
    }

    /// Dispatch a keyboard key (Enter, Tab, Escape, Space, ArrowDown, Backspace, etc.)
    /// with optional modifiers against an optional target ref/selector or activeElement.
    private func agentPressKey(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard let resolved = resolveTargetTab(from: action) else {
            completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
            return
        }
        if resolved.index != activeTabIndex && (action["background"] as? Bool) != true {
            _ = selectTab(at: resolved.index)
        }
        let tab = resolved.tab

        let rawKey = ((action["key"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if rawKey.isEmpty {
            completion(["ok": false, "error": "press_key requires a key name."])
            return
        }
        let ref = (action["ref"] as? String) ?? ""
        let selector = (action["selector"] as? String) ?? ""
        let modifiers = (action["modifiers"] as? [String]) ?? []
        let modJson = (try? String(data: JSONSerialization.data(withJSONObject: modifiers), encoding: .utf8)) ?? "[]"

        let js = """
        (function(ref, sel, rawKey, mods) {
          \(Self.deepDomHelpersJS)
          const roots = [];
          collectRoots(document, roots, new Set(), null);
          let el = null;
          if (ref) el = querySelectorDeep(roots, '[data-digby-ref="' + CSS.escape(ref) + '"]');
          if (!el && sel) el = querySelectorDeep(roots, sel);
          if (el && typeof el.focus === 'function') el.focus();
          if (!el) el = document.activeElement || document.body;

          const keyAlias = { return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: ' ', backspace: 'Backspace', delete: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
          const key = keyAlias[rawKey.toLowerCase()] || rawKey;
          const codeMap = { Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', ' ': 'Space', Backspace: 'Backspace', Delete: 'Delete', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight' };
          const keyCodeMap = { Enter: 13, Escape: 27, Tab: 9, ' ': 32, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 };
          const lowerMods = (mods || []).map((m) => String(m || '').toLowerCase());
          const opts = {
            key,
            code: codeMap[key] || key,
            keyCode: keyCodeMap[key] || 0,
            which: keyCodeMap[key] || 0,
            ctrlKey: lowerMods.includes('ctrl') || lowerMods.includes('control'),
            metaKey: lowerMods.includes('meta') || lowerMods.includes('cmd') || lowerMods.includes('command'),
            shiftKey: lowerMods.includes('shift'),
            altKey: lowerMods.includes('alt') || lowerMods.includes('option'),
            bubbles: true,
            cancelable: true
          };
          el.dispatchEvent(new KeyboardEvent('keydown', opts));
          el.dispatchEvent(new KeyboardEvent('keypress', opts));
          el.dispatchEvent(new KeyboardEvent('keyup', opts));

          if (key === 'Tab') {
            const focusables = querySelectorAllDeep(roots, 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
              .map((x) => x.el)
              .filter((x) => isVisible(x));
            const curIdx = focusables.indexOf(el);
            if (focusables.length > 0) {
              const nextIdx = opts.shiftKey
                ? (curIdx <= 0 ? focusables.length - 1 : curIdx - 1)
                : (curIdx < 0 || curIdx >= focusables.length - 1 ? 0 : curIdx + 1);
              focusables[nextIdx].focus();
            }
          } else if (key === 'Enter') {
            const form = el && (el.form || (el.closest ? el.closest('form') : null));
            if (form && el.tagName && /^(INPUT|SELECT)$/.test(el.tagName)) {
              if (typeof form.requestSubmit === 'function') {
                try { form.requestSubmit(); } catch (e) {}
              }
            }
          }
          return JSON.stringify({ ok: true, key, url: location.href });
        })(\(Self.jsStringLiteral(ref)), \(Self.jsStringLiteral(selector)), \(Self.jsStringLiteral(rawKey)), \(modJson));
        """

        tab.webView.evaluateJavaScript(js) { [weak self, weak tab] _, error in
            guard let self = self, let tab = tab else { return }
            if let error = error {
                completion(["ok": false, "error": "press_key failed: \(error.localizedDescription)"])
                return
            }
            self.waitForPossibleNavigationAndExtract(on: tab, fallbackTab: tab, completion: completion)
        }
    }

    /// Bounded wait (0.5..10s) for SPA hydration or a selector/text to appear.
    private func agentWait(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard let resolved = resolveTargetTab(from: action) else {
            completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
            return
        }
        let tab = resolved.tab
        let rawSecs = (action["seconds"] as? NSNumber)?.doubleValue ?? 2.0
        let secs = max(0.5, min(10.0, rawSecs))
        let waitSelector = ((action["selector"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let waitText = ((action["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        if waitSelector.isEmpty && waitText.isEmpty {
            DispatchQueue.main.asyncAfter(deadline: .now() + secs) { [weak self, weak tab] in
                guard let self = self, let tab = tab else { return }
                self.extractPageContent(on: tab, format: "snapshot", completion: completion)
            }
            return
        }

        let deadline = Date().addingTimeInterval(secs)
        self.pollAgentWait(tab: tab, selector: waitSelector, text: waitText, deadline: deadline, completion: completion)
    }

    private func pollAgentWait(tab: SidebarTab, selector: String, text: String, deadline: Date, completion: @escaping ([String: Any]) -> Void) {
        let probeJs = """
        (function(sel, txt) {
          \(Self.deepDomHelpersJS)
          const roots = [];
          collectRoots(document, roots, new Set(), null);
          if (sel) {
            const el = querySelectorDeep(roots, sel);
            if (el && isVisible(el)) return true;
          }
          if (txt) {
            const want = txt.toLowerCase();
            const body = (document.body && document.body.innerText) ? document.body.innerText.toLowerCase() : '';
            if (body.includes(want)) return true;
          }
          return false;
        })(\(Self.jsStringLiteral(selector)), \(Self.jsStringLiteral(text)));
        """
        tab.webView.evaluateJavaScript(probeJs) { [weak self, weak tab] val, _ in
            guard let self = self, let tab = tab else { return }
            if (val as? Bool) == true || Date() >= deadline {
                self.extractPageContent(on: tab, format: "snapshot", completion: completion)
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self, weak tab] in
                    guard let self = self, let tab = tab else { return }
                    self.pollAgentWait(tab: tab, selector: selector, text: text, deadline: deadline, completion: completion)
                }
            }
        }
    }

    private func waitForPossibleNavigationAndExtract(on preferredTab: SidebarTab, fallbackTab: SidebarTab, completion: @escaping ([String: Any]) -> Void) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self, weak preferredTab, weak fallbackTab] in
            guard let self = self else { return }
            let target = preferredTab ?? fallbackTab ?? self.activeTab
            if target.webView.isLoading {
                self.waitForNextNavigation(on: target, timeoutSec: 12.0) { [weak self, weak target] _ in
                    guard let self = self, let target = target else { return }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self, weak target] in
                        guard let self = self, let target = target else { return }
                        self.extractPageContent(on: target, format: "snapshot", completion: completion)
                    }
                }
            } else {
                self.settleDomAndExtract(on: target, lastSig: "", attempts: 0, completion: completion)
            }
        }
    }

    /// Bounded SPA DOM-quiet settle (up to ~600ms) so dynamic modals, dropdowns,
    /// and async validation messages finish rendering before snapshotting.
    private func settleDomAndExtract(on target: SidebarTab, lastSig: String, attempts: Int, completion: @escaping ([String: Any]) -> Void) {
        let nextAttempts = attempts + 1
        target.webView.evaluateJavaScript("(document.body ? document.body.innerText.length : 0) + ':' + document.querySelectorAll('input,select,textarea,button,[role=\"option\"],[role=\"dialog\"]').length") { [weak self, weak target] val, _ in
            guard let self = self, let target = target else { return }
            let sig = (val as? String) ?? ""
            if (!sig.isEmpty && sig == lastSig) || nextAttempts >= 3 {
                self.extractPageContent(on: target, format: "snapshot", completion: completion)
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self, weak target] in
                    guard let self = self, let target = target else { return }
                    self.settleDomAndExtract(on: target, lastSig: sig, attempts: nextAttempts, completion: completion)
                }
            }
        }
    }

    private func agentScroll(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard let resolved = resolveTargetTab(from: action) else {
            completion(["ok": false, "error": "Tab not found. Call list_tabs to see open tabs."])
            return
        }
        if resolved.index != activeTabIndex && (action["background"] as? Bool) != true {
            _ = selectTab(at: resolved.index)
        }
        let tab = resolved.tab

        let direction = (action["direction"] as? String) ?? "down"
        let amount = (action["amount"] as? NSNumber)?.intValue ?? 0
        let js = """
        (function(dir, amt) {
          const step = amt > 0 ? amt : Math.max(300, Math.round(window.innerHeight * 0.78));
          if (dir === 'top') window.scrollTo(0, 0);
          else if (dir === 'bottom') window.scrollTo(0, document.body.scrollHeight || 999999);
          else if (dir === 'up') window.scrollBy(0, -step);
          else window.scrollBy(0, step);
          return JSON.stringify({ scrollY: Math.round(window.scrollY), scrollHeight: document.body ? document.body.scrollHeight : 0 });
        })(\(Self.jsStringLiteral(direction)), \(amount));
        """
        tab.webView.evaluateJavaScript(js) { [weak self, weak tab] _, error in
            guard let self = self, let tab = tab else { return }
            if let error = error {
                completion(["ok": false, "error": "Scroll failed: \(error.localizedDescription)"])
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self, weak tab] in
                guard let self = self, let tab = tab else { return }
                self.extractPageContent(on: tab, format: "snapshot", completion: completion)
            }
        }
    }

    /// Ticket 3676aa63 — fetch a URL's RAW BYTES with the sidebar web view's
    /// own cookie store (native URLSession GET — no page JavaScript runs, so a
    /// Download button whose click throws and blanks the page cannot break it).
    /// The backend mints the GeneratedFile row from `downloadBase64`.
    private func agentDownload(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        let rawURL = ((action["url"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = validateHttpURL(rawURL), url.host != nil else {
            completion(["ok": false, "error": "download requires an http(s) url"])
            return
        }
        let maxBytes = 25 * 1024 * 1024
        WKWebsiteDataStore.default().httpCookieStore.getAllCookies { [weak self] cookies in
            var request = URLRequest(url: url)
            request.timeoutInterval = 45
            // Cookies come from the web view's own jar (WKWebsiteDataStore) via the
            // explicit header below; URLSession's separate cookie storage must not add
            // a second Cookie header (review N2).
            request.httpShouldHandleCookies = false
            if let header = BoundedAgentDownloadDelegate.cookieHeader(for: url, cookies: cookies) {
                request.setValue(header, forHTTPHeaderField: "Cookie")
            }
            request.setValue(
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
                forHTTPHeaderField: "User-Agent"
            )
            // Bounded streaming download: reject early on expectedContentLength > 25MB,
            // abort immediately if body bytes overflow, and re-derive/strip Cookie on
            // redirects so cross-host redirects never leak session cookies.
            let delegate = BoundedAgentDownloadDelegate(maxBytes: maxBytes, cookies: cookies) { data, http, error in
                DispatchQueue.main.async {
                    if let error = error {
                        completion(["ok": false, "error": error])
                        return
                    }
                    let status = http?.statusCode ?? 0
                    if status >= 400 {
                        completion(["ok": false, "error": "Download failed: HTTP \(status)"])
                        return
                    }
                    guard let data = data, !data.isEmpty else {
                        completion(["ok": false, "error": "Download returned no bytes"])
                        return
                    }
                    let mime = http?.value(forHTTPHeaderField: "Content-Type")?
                        .split(separator: ";").first
                        .map { $0.trimmingCharacters(in: .whitespaces) } ?? "application/octet-stream"
                    let filename = self?.sidebarDownloadFilename(http, url) ?? "download"
                    completion([
                        "ok": true,
                        "result": self?.enrichResult([
                            "url": rawURL,
                            "downloadBase64": data.base64EncodedString(),
                            "downloadBytes": data.count,
                            "downloadFilename": filename,
                            "downloadMime": mime,
                        ], tab: self?.activeTab) ?? [:],
                    ])
                }
            }
            let session = URLSession(configuration: .ephemeral, delegate: delegate, delegateQueue: nil)
            delegate.attach(session: session)
            session.dataTask(with: request).resume()
        }
    }

    /// Ticket 3676aa63 — the download's file name: Content-Disposition
    /// (RFC 5987 `filename*` first, then `filename=`), else the URL's last
    /// path segment, else 'download'. Separators are stripped — a label only.
    private func sidebarDownloadFilename(_ response: HTTPURLResponse?, _ url: URL) -> String {
        var name = ""
        if let disp = response?.value(forHTTPHeaderField: "Content-Disposition") {
            if let r = disp.range(of: "filename*=", options: .caseInsensitive) {
                var v = String(disp[r.upperBound...])
                if let semi = v.firstIndex(of: ";") { v = String(v[..<semi]) }
                if let sep = v.range(of: "''") { v = String(v[sep.upperBound...]) }
                v = v.trimmingCharacters(in: CharacterSet(charactersIn: " \"\r\n"))
                if let dec = v.removingPercentEncoding { v = dec }
                name = v
            } else if let r = disp.range(of: "filename=", options: .caseInsensitive) {
                var v = String(disp[r.upperBound...])
                if let semi = v.firstIndex(of: ";") { v = String(v[..<semi]) }
                v = v.trimmingCharacters(in: CharacterSet(charactersIn: " \"\r\n"))
                name = v
            }
        }
        if name.isEmpty { name = url.lastPathComponent }
        if name.isEmpty { name = "download" }
        name = name.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "\\", with: "_")
        name = name.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ")
        return String(name.prefix(120))
    }

    private func agentScreenshot(on tab: SidebarTab, quality: Double, completion: @escaping ([String: Any]) -> Void) {
        let webView = tab.webView
        let config = WKSnapshotConfiguration()
        let bounds = webView.bounds
        if bounds.width > 1280 {
            config.snapshotWidth = NSNumber(value: 1280)
        }
        webView.takeSnapshot(with: config) { [weak self, weak tab] image, error in
            guard let self = self, let tab = tab else { return }
            if let error = error {
                completion(["ok": false, "error": "Snapshot failed: \(error.localizedDescription)"])
                return
            }
            guard let image = image,
                  let tiff = image.tiffRepresentation,
                  let rep = NSBitmapImageRep(data: tiff) else {
                completion(["ok": false, "error": "Could not encode sidebar snapshot."])
                return
            }
            let clampedQ = max(0.3, min(0.95, quality / 100.0))
            guard let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: clampedQ]) else {
                completion(["ok": false, "error": "Could not compress JPEG snapshot."])
                return
            }
            completion([
                "ok": true,
                "result": self.enrichResult([
                    "url": tab.resolvedURLString,
                    "screenshotBase64": jpeg.base64EncodedString(),
                    "screenshotMime": "image/jpeg",
                ], tab: tab),
            ])
        }
    }

    /// Health read-back (ticket bb89fe35): round-trips a trivial JS evaluation
    /// through the target tab's WKWebView so a hung WebContent process is DETECTED
    /// instead of stalling the backend's dispatch timeout.
    private func agentPing(on tab: SidebarTab, completion: @escaping ([String: Any]) -> Void) {
        var answered = false
        let deadline = DispatchWorkItem { [weak self, weak tab] in
            guard !answered else { return }
            answered = true
            completion([
                "ok": false,
                "error": "Sidebar web view unresponsive (JS round-trip timed out after 5s). Restart it with the restart action, or fully quit and reopen Digby.app.",
                "result": self?.enrichResult(["url": tab?.resolvedURLString ?? ""], tab: tab) ?? ["url": ""],
            ])
        }
        tab.pendingPingTimeout?.cancel()
        tab.pendingPingTimeout = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + 5.0, execute: deadline)
        tab.webView.evaluateJavaScript("Date.now()") { [weak self, weak tab] _, _ in
            DispatchQueue.main.async {
                guard !answered else { return }
                answered = true
                deadline.cancel()
                if tab?.pendingPingTimeout === deadline { tab?.pendingPingTimeout = nil }
                let wv = tab?.webView
                completion([
                    "ok": true,
                    "result": self?.enrichResult([
                        "url": wv?.url?.absoluteString ?? "",
                        "health": [
                            "jsAlive": true,
                            "isLoading": wv?.isLoading ?? false,
                            "estimatedProgress": wv?.estimatedProgress ?? 0.0,
                        ],
                    ], tab: tab) ?? [:],
                ])
            }
        }
    }

    /// Hard reset (ticket bb89fe35): re-creates the target tab's WKWebView in
    /// place while preserving all other open tabs.
    private func restartWebView(for tab: SidebarTab, completion: @escaping ([String: Any]) -> Void) {
        let previousURL = tab.webView.url ?? tab.url
        finishPendingNav(on: tab, error: NSError(
            domain: "DigbySidebarBrowser",
            code: -1002,
            userInfo: [NSLocalizedDescriptionKey: "Sidebar web view restarted"]
        ))
        tab.webView.stopLoading()
        tab.invalidateTimersAndKVO()
        tab.webView.removeFromSuperview()

        tab.webView = makeWebView(configuration: nil)
        mountTabWebView(tab)
        observeTab(tab)
        updateTabVisibility()
        pendingDownloadDests.removeAll()
        if let url = previousURL, url.absoluteString != "about:blank" {
            load(url: url, in: tab)
        }
        syncToolbarToActiveTab()
        notifyStateChange()
        completion([
            "ok": true,
            "result": enrichResult([
                "url": previousURL?.absoluteString ?? "",
                "restarted": true,
            ], tab: tab),
        ])
    }

    private static func jsStringLiteral(_ s: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [s]),
              let arr = String(data: data, encoding: .utf8),
              arr.count >= 2 else {
            return "\"\""
        }
        return String(arr.dropFirst().dropLast())
    }

    // MARK: - Setup Chrome & Layout

    private func setupChrome() {
        containerView.wantsLayer = true

        // Multi-tab strip
        tabBarView.translatesAutoresizingMaskIntoConstraints = false
        tabBarView.fillColor = .windowBackgroundColor

        tabScrollView.translatesAutoresizingMaskIntoConstraints = false
        tabScrollView.drawsBackground = false
        tabScrollView.contentView.drawsBackground = false
        tabScrollView.hasHorizontalScroller = false
        tabScrollView.hasVerticalScroller = false
        tabScrollView.borderType = .noBorder

        tabStackView.translatesAutoresizingMaskIntoConstraints = false
        tabStackView.orientation = .horizontal
        tabStackView.alignment = .centerY
        tabStackView.spacing = 4
        tabStackView.edgeInsets = NSEdgeInsets(top: 0, left: 6, bottom: 0, right: 6)
        tabScrollView.documentView = tabStackView

        configureButton(newTabButton, symbol: "plus", tooltip: "New Tab (⌥⌘T)", action: #selector(newTabClicked))

        // Navigation toolbar
        toolbarView.translatesAutoresizingMaskIntoConstraints = false
        toolbarView.fillColor = .windowBackgroundColor

        configureButton(backButton, symbol: "chevron.left", tooltip: "Back", action: #selector(goBack))
        configureButton(forwardButton, symbol: "chevron.right", tooltip: "Forward", action: #selector(goForward))
        configureButton(reloadButton, symbol: "arrow.clockwise", tooltip: "Reload", action: #selector(reloadOrStop))
        configureButton(openExternalButton, symbol: "safari", tooltip: "Open in Default Browser", action: #selector(openInDefaultBrowser))
        configureButton(closeButton, symbol: "xmark", tooltip: "Close Sidebar Browser (⇧⌘B)", action: #selector(closeClicked))

        teachButton.translatesAutoresizingMaskIntoConstraints = false
        teachButton.bezelStyle = .rounded
        teachButton.controlSize = .small
        teachButton.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        teachButton.imagePosition = .imageLeading
        teachButton.title = "Teach"
        teachButton.toolTip = "Teach Digby (Watch Me Once)"
        teachButton.target = self
        teachButton.action = #selector(toggleTeachDemo)
        teachButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        if let img = NSImage(systemSymbolName: "record.circle", accessibilityDescription: "Teach Digby") {
            teachButton.image = img.withSymbolConfiguration(.init(pointSize: 12, weight: .medium))
        }
        teachButton.contentTintColor = .labelColor

        backButton.isEnabled = false
        forwardButton.isEnabled = false

        urlField.translatesAutoresizingMaskIntoConstraints = false
        urlField.placeholderString = "Search or enter website URL…"
        urlField.font = NSFont.systemFont(ofSize: 12)
        urlField.lineBreakMode = .byTruncatingTail
        urlField.usesSingleLineMode = true
        urlField.isBezeled = true
        urlField.bezelStyle = .roundedBezel
        urlField.focusRingType = .default
        urlField.delegate = self

        progressFill.translatesAutoresizingMaskIntoConstraints = false
        progressFill.fillColor = .controlAccentColor
        progressFill.isHidden = true

        // Collapsible Agent Status Banner
        agentBannerView.translatesAutoresizingMaskIntoConstraints = false
        agentBannerView.isHidden = true

        agentBannerDot.translatesAutoresizingMaskIntoConstraints = false
        agentBannerDot.cornerRadiusValue = 4

        agentBannerLabel.translatesAutoresizingMaskIntoConstraints = false
        agentBannerLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        agentBannerLabel.textColor = .labelColor
        agentBannerLabel.lineBreakMode = .byTruncatingTail
        agentBannerLabel.maximumNumberOfLines = 1
        agentBannerLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        agentBannerButton.translatesAutoresizingMaskIntoConstraints = false
        agentBannerButton.bezelStyle = .rounded
        agentBannerButton.controlSize = .small
        agentBannerButton.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        agentBannerButton.target = self
        agentBannerButton.action = #selector(agentBannerActionClicked)
        agentBannerButton.setContentCompressionResistancePriority(.required, for: .horizontal)

        webViewHost.translatesAutoresizingMaskIntoConstraints = false
    }

    private func configureButton(_ btn: NSButton, symbol: String, tooltip: String, action: Selector) {
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 6
        btn.toolTip = tooltip
        btn.target = self
        btn.action = action
        if let img = NSImage(systemSymbolName: symbol, accessibilityDescription: tooltip) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 13, weight: .medium)
            btn.image = img.withSymbolConfiguration(cfg)
        } else {
            btn.title = tooltip
        }
        btn.contentTintColor = .labelColor
        NSLayoutConstraint.activate([
            btn.widthAnchor.constraint(equalToConstant: 26),
            btn.heightAnchor.constraint(equalToConstant: 26),
        ])
    }

    private func setupLayout() {
        let tabSeparator = NSBox()
        tabSeparator.translatesAutoresizingMaskIntoConstraints = false
        tabSeparator.boxType = .separator

        let separator = NSBox()
        separator.translatesAutoresizingMaskIntoConstraints = false
        separator.boxType = .separator

        let bannerSeparator = NSBox()
        bannerSeparator.translatesAutoresizingMaskIntoConstraints = false
        bannerSeparator.boxType = .separator

        tabBarView.addSubview(tabScrollView)
        tabBarView.addSubview(newTabButton)
        tabBarView.addSubview(tabSeparator)

        toolbarView.addSubview(backButton)
        toolbarView.addSubview(forwardButton)
        toolbarView.addSubview(reloadButton)
        toolbarView.addSubview(urlField)
        toolbarView.addSubview(teachButton)
        toolbarView.addSubview(openExternalButton)
        toolbarView.addSubview(closeButton)
        toolbarView.addSubview(separator)
        toolbarView.addSubview(progressFill)

        agentBannerView.addSubview(agentBannerDot)
        agentBannerView.addSubview(agentBannerLabel)
        agentBannerView.addSubview(agentBannerButton)
        agentBannerView.addSubview(bannerSeparator)

        containerView.addSubview(tabBarView)
        containerView.addSubview(toolbarView)
        containerView.addSubview(agentBannerView)
        containerView.addSubview(webViewHost)

        progressWidthConstraint = progressFill.widthAnchor.constraint(equalToConstant: 0)
        agentBannerHeightConstraint = agentBannerView.heightAnchor.constraint(equalToConstant: 0)

        NSLayoutConstraint.activate([
            tabBarView.topAnchor.constraint(equalTo: containerView.topAnchor),
            tabBarView.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            tabBarView.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            tabBarView.heightAnchor.constraint(equalToConstant: 32),

            tabScrollView.topAnchor.constraint(equalTo: tabBarView.topAnchor),
            tabScrollView.leadingAnchor.constraint(equalTo: tabBarView.leadingAnchor),
            tabScrollView.trailingAnchor.constraint(equalTo: newTabButton.leadingAnchor, constant: -4),
            tabScrollView.bottomAnchor.constraint(equalTo: tabSeparator.topAnchor),

            tabStackView.topAnchor.constraint(equalTo: tabScrollView.contentView.topAnchor),
            tabStackView.bottomAnchor.constraint(equalTo: tabScrollView.contentView.bottomAnchor),
            tabStackView.leadingAnchor.constraint(equalTo: tabScrollView.contentView.leadingAnchor),
            tabStackView.heightAnchor.constraint(equalTo: tabScrollView.heightAnchor),

            newTabButton.trailingAnchor.constraint(equalTo: tabBarView.trailingAnchor, constant: -6),
            newTabButton.centerYAnchor.constraint(equalTo: tabBarView.centerYAnchor),

            tabSeparator.leadingAnchor.constraint(equalTo: tabBarView.leadingAnchor),
            tabSeparator.trailingAnchor.constraint(equalTo: tabBarView.trailingAnchor),
            tabSeparator.bottomAnchor.constraint(equalTo: tabBarView.bottomAnchor),

            toolbarView.topAnchor.constraint(equalTo: tabBarView.bottomAnchor),
            toolbarView.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            toolbarView.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            toolbarView.heightAnchor.constraint(equalToConstant: 42),

            backButton.leadingAnchor.constraint(equalTo: toolbarView.leadingAnchor, constant: 8),
            backButton.centerYAnchor.constraint(equalTo: toolbarView.centerYAnchor),

            forwardButton.leadingAnchor.constraint(equalTo: backButton.trailingAnchor, constant: 2),
            forwardButton.centerYAnchor.constraint(equalTo: toolbarView.centerYAnchor),

            reloadButton.leadingAnchor.constraint(equalTo: forwardButton.trailingAnchor, constant: 2),
            reloadButton.centerYAnchor.constraint(equalTo: toolbarView.centerYAnchor),

            urlField.leadingAnchor.constraint(equalTo: reloadButton.trailingAnchor, constant: 6),
            urlField.trailingAnchor.constraint(equalTo: teachButton.leadingAnchor, constant: -6),
            urlField.centerYAnchor.constraint(equalTo: toolbarView.centerYAnchor),

            teachButton.trailingAnchor.constraint(equalTo: openExternalButton.leadingAnchor, constant: -4),
            teachButton.centerYAnchor.constraint(equalTo: toolbarView.centerYAnchor),

            openExternalButton.trailingAnchor.constraint(equalTo: closeButton.leadingAnchor, constant: -4),
            openExternalButton.centerYAnchor.constraint(equalTo: toolbarView.centerYAnchor),

            closeButton.trailingAnchor.constraint(equalTo: toolbarView.trailingAnchor, constant: -8),
            closeButton.centerYAnchor.constraint(equalTo: toolbarView.centerYAnchor),

            separator.leadingAnchor.constraint(equalTo: toolbarView.leadingAnchor),
            separator.trailingAnchor.constraint(equalTo: toolbarView.trailingAnchor),
            separator.bottomAnchor.constraint(equalTo: toolbarView.bottomAnchor),

            progressFill.leadingAnchor.constraint(equalTo: toolbarView.leadingAnchor),
            progressFill.bottomAnchor.constraint(equalTo: toolbarView.bottomAnchor),
            progressFill.heightAnchor.constraint(equalToConstant: 2),
            progressWidthConstraint,

            agentBannerView.topAnchor.constraint(equalTo: toolbarView.bottomAnchor),
            agentBannerView.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            agentBannerView.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            agentBannerHeightConstraint,

            agentBannerDot.leadingAnchor.constraint(equalTo: agentBannerView.leadingAnchor, constant: 10),
            agentBannerDot.centerYAnchor.constraint(equalTo: agentBannerView.centerYAnchor),
            agentBannerDot.widthAnchor.constraint(equalToConstant: 8),
            agentBannerDot.heightAnchor.constraint(equalToConstant: 8),

            agentBannerLabel.leadingAnchor.constraint(equalTo: agentBannerDot.trailingAnchor, constant: 8),
            agentBannerLabel.trailingAnchor.constraint(lessThanOrEqualTo: agentBannerButton.leadingAnchor, constant: -8),
            agentBannerLabel.centerYAnchor.constraint(equalTo: agentBannerView.centerYAnchor),

            agentBannerButton.trailingAnchor.constraint(equalTo: agentBannerView.trailingAnchor, constant: -10),
            agentBannerButton.centerYAnchor.constraint(equalTo: agentBannerView.centerYAnchor),

            bannerSeparator.leadingAnchor.constraint(equalTo: agentBannerView.leadingAnchor),
            bannerSeparator.trailingAnchor.constraint(equalTo: agentBannerView.trailingAnchor),
            bannerSeparator.bottomAnchor.constraint(equalTo: agentBannerView.bottomAnchor),

            webViewHost.topAnchor.constraint(equalTo: agentBannerView.bottomAnchor),
            webViewHost.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            webViewHost.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            webViewHost.bottomAnchor.constraint(equalTo: containerView.bottomAnchor),
        ])
    }

    private func rebuildTabBar() {
        let rebuild = { [weak self] in
            guard let self = self else { return }
            for v in self.tabStackView.arrangedSubviews {
                self.tabStackView.removeArrangedSubview(v)
                v.removeFromSuperview()
            }
            let showClose = self.tabs.count > 1
            for (idx, tab) in self.tabs.enumerated() {
                let active = (idx == self.activeTabIndex)
                let tip = tab.resolvedURLString.isEmpty ? tab.displayTitle : "\(tab.displayTitle)\n\(tab.resolvedURLString)"
                let pill = SidebarTabPillView(
                    tabId: tab.id,
                    title: tab.displayTitle,
                    tooltip: tip,
                    active: active,
                    loading: tab.isLoading,
                    agentDriving: tab.isAgentDriving,
                    showClose: showClose
                )
                pill.onSelect = { [weak self] in
                    self?.selectTab(id: tab.id)
                }
                pill.onClose = { [weak self] in
                    self?.closeTab(id: tab.id, allowCloseSidebar: true)
                }
                self.tabStackView.addArrangedSubview(pill)
            }
            self.tabStackView.layoutSubtreeIfNeeded()
        }
        if Thread.isMainThread { rebuild() } else { DispatchQueue.main.async(execute: rebuild) }
    }

    private func updatePasskeyHintBanner() {
        let update = { [weak self] in
            guard let self = self else { return }
            guard self.agentBannerMode == "idle" && !self.isTeaching else { return }
            let host = (self.activeTab.webView.url ?? self.activeTab.url)?.host?.lowercased() ?? ""
            let isGoogleAuth = host == "accounts.google.com"
            if isGoogleAuth && !self.passkeyHintDismissed {
                self.showingPasskeyHint = true
                self.agentBannerView.isHidden = false
                self.agentBannerHeightConstraint.constant = 36
                self.agentBannerView.fillColor = NSColor.systemYellow.withAlphaComponent(0.16)
                self.agentBannerDot.fillColor = .systemOrange
                self.agentBannerLabel.stringValue = "Passkeys aren’t allowed in embedded views — tap “Try another way” (Google Prompt, Authenticator, or SMS)."
                self.agentBannerButton.title = "Dismiss"
                self.agentBannerButton.isHidden = false
            } else {
                self.showingPasskeyHint = false
                self.agentBannerHeightConstraint.constant = 0
                self.agentBannerView.isHidden = true
            }
            self.containerView.layoutSubtreeIfNeeded()
        }
        if Thread.isMainThread { update() } else { DispatchQueue.main.async(execute: update) }
    }

    private func syncToolbarToActiveTab() {
        let sync = { [weak self] in
            guard let self = self, self.tabs.indices.contains(self.activeTabIndex) else { return }
            let tab = self.tabs[self.activeTabIndex]
            self.backButton.isEnabled = tab.canGoBack
            self.forwardButton.isEnabled = tab.canGoForward
            if self.hostWindow?.firstResponder !== self.urlField.currentEditor() {
                self.urlField.stringValue = tab.resolvedURLString
            }
            let sym = tab.isLoading ? "xmark" : "arrow.clockwise"
            let tip = tab.isLoading ? "Stop Loading" : "Reload"
            if let img = NSImage(systemSymbolName: sym, accessibilityDescription: tip) {
                self.reloadButton.image = img.withSymbolConfiguration(.init(pointSize: 13, weight: .medium))
            }
            self.reloadButton.toolTip = tip
            let totalWidth = self.toolbarView.bounds.width
            self.progressWidthConstraint.constant = totalWidth * CGFloat(max(0, min(1, tab.estimatedProgress)))
            self.progressFill.isHidden = !tab.isLoading && tab.estimatedProgress >= 1.0
            self.updatePasskeyHintBanner()
        }
        if Thread.isMainThread { sync() } else { DispatchQueue.main.async(execute: sync) }
    }

    private func observeTab(_ tab: SidebarTab) {
        let wv = tab.webView
        tab.kvoObservations.append(wv.observe(\.canGoBack, options: [.initial, .new]) { [weak self, weak tab] wv, _ in
            DispatchQueue.main.async {
                guard let self = self, let tab = tab else { return }
                tab.canGoBack = wv.canGoBack
                if tab === self.activeTab { self.backButton.isEnabled = wv.canGoBack }
            }
        })
        tab.kvoObservations.append(wv.observe(\.canGoForward, options: [.initial, .new]) { [weak self, weak tab] wv, _ in
            DispatchQueue.main.async {
                guard let self = self, let tab = tab else { return }
                tab.canGoForward = wv.canGoForward
                if tab === self.activeTab { self.forwardButton.isEnabled = wv.canGoForward }
            }
        })
        tab.kvoObservations.append(wv.observe(\.title, options: [.new]) { [weak self, weak tab] wv, _ in
            DispatchQueue.main.async {
                guard let self = self, let tab = tab else { return }
                if let t = wv.title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
                    tab.title = t
                    self.rebuildTabBar()
                    self.notifyStateChange()
                }
            }
        })
        tab.kvoObservations.append(wv.observe(\.url, options: [.new]) { [weak self, weak tab] wv, _ in
            DispatchQueue.main.async {
                guard let self = self, let tab = tab, let u = wv.url else { return }
                tab.url = u
                if tab.title == "New Tab", let host = u.host, !host.isEmpty {
                    tab.title = host.replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression)
                }
                if tab === self.activeTab && self.hostWindow?.firstResponder !== self.urlField.currentEditor() {
                    self.urlField.stringValue = (u.absoluteString == "about:blank") ? "" : u.absoluteString
                }
                if self.isTeaching {
                    self.recordNavigationIfNeeded(rawUrl: u.absoluteString)
                }
                self.rebuildTabBar()
                if tab === self.activeTab { self.updatePasskeyHintBanner() }
                self.notifyStateChange()
            }
        })
        tab.kvoObservations.append(wv.observe(\.isLoading, options: [.initial, .new]) { [weak self, weak tab] wv, _ in
            DispatchQueue.main.async {
                guard let self = self, let tab = tab else { return }
                tab.isLoading = wv.isLoading
                if tab === self.activeTab {
                    let sym = wv.isLoading ? "xmark" : "arrow.clockwise"
                    let tip = wv.isLoading ? "Stop Loading" : "Reload"
                    if let img = NSImage(systemSymbolName: sym, accessibilityDescription: tip) {
                        self.reloadButton.image = img.withSymbolConfiguration(.init(pointSize: 13, weight: .medium))
                    }
                    self.reloadButton.toolTip = tip
                    self.progressFill.isHidden = !wv.isLoading
                }
                self.rebuildTabBar()
                if tab === self.activeTab { self.updatePasskeyHintBanner() }
                self.notifyStateChange()
            }
        })
        tab.kvoObservations.append(wv.observe(\.estimatedProgress, options: [.new]) { [weak self, weak tab] wv, _ in
            DispatchQueue.main.async {
                guard let self = self, let tab = tab else { return }
                tab.estimatedProgress = wv.estimatedProgress
                if tab === self.activeTab {
                    let totalWidth = self.toolbarView.bounds.width
                    self.progressWidthConstraint.constant = totalWidth * CGFloat(max(0, min(1, wv.estimatedProgress)))
                    self.progressFill.isHidden = !wv.isLoading && wv.estimatedProgress >= 1.0
                }
            }
        })
    }

    // MARK: - Actions

    @objc private func newTabClicked() {
        _ = newTab(url: nil, activate: true, focusBar: true)
    }

    @objc private func goBack() { if webView.canGoBack { webView.goBack() } }
    @objc private func goForward() { if webView.canGoForward { webView.goForward() } }
    @objc private func reloadOrStop() {
        if webView.isLoading { webView.stopLoading() } else { webView.reload() }
    }
    @objc private func openInDefaultBrowser() {
        if let u = webView.url ?? currentURL, u.absoluteString != "about:blank" {
            NSWorkspace.shared.open(u)
        }
    }
    @objc private func closeClicked() {
        onClose?()
    }
    @objc private func agentBannerActionClicked() {
        if showingPasskeyHint && agentBannerMode == "idle" && !isTeaching {
            passkeyHintDismissed = true
            updatePasskeyHintBanner()
            return
        }
        if isTeaching && agentBannerMode == "idle" {
            _ = stopTeachDemo()
            return
        }
        guard let runId = activeAgentRunId else { return }
        if agentBannerMode == "takeover" {
            onAgentHandBack?(runId)
        } else {
            onAgentTakeOver?(runId)
        }
    }

    // MARK: - NSTextFieldDelegate (Address Bar Enter — URL or Search)

    private static func resolveAddressBarInput(_ input: String) -> URL? {
        let raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return nil }
        if raw.contains("://") {
            guard let u = URL(string: raw),
                  let scheme = u.scheme?.lowercased(),
                  scheme == "http" || scheme == "https" else { return nil }
            return u
        }
        let hasSpaces = raw.rangeOfCharacter(from: .whitespacesAndNewlines) != nil
        let looksLikeHost = !hasSpaces && (raw.contains(".") || raw.hasPrefix("localhost") || raw.contains(":"))
        if looksLikeHost {
            let prefix = (raw.hasPrefix("localhost") || raw.hasPrefix("127.0.0.1")) ? "http://" : "https://"
            if let u = URL(string: prefix + raw) { return u }
        }
        var comps = URLComponents(string: "https://duckduckgo.com/")
        comps?.queryItems = [URLQueryItem(name: "q", value: raw)]
        return comps?.url
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            if let u = Self.resolveAddressBarInput(urlField.stringValue) {
                open(url: u)
            }
            hostWindow?.makeFirstResponder(webView)
            return true
        }
        return false
    }

    // MARK: - WKNavigationDelegate / WKUIDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let t = tab(for: webView) {
            if let title = webView.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                t.title = title
            }
            finishPendingNav(on: t, error: nil)
            rebuildTabBar()
            notifyStateChange()
        }
        if isTeaching {
            if let u = webView.url?.absoluteString {
                recordNavigationIfNeeded(rawUrl: u)
            }
            injectTeachRecorderScript(into: webView)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        if let t = tab(for: webView) {
            finishPendingNav(on: t, error: error)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        if let t = tab(for: webView) {
            finishPendingNav(on: t, error: error)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // Links with target="_blank" and JS window.open() OAuth popups open in a
        // REAL new sidebar tab using WebKit's passed `configuration` so
        // window.opener / postMessage handshakes complete natively.
        if navigationAction.targetFrame == nil {
            if tabs.count < maxTabs {
                let popupWV = makeWebView(configuration: configuration)
                let newTabItem = SidebarTab(id: makeTabId(), webView: popupWV, url: navigationAction.request.url)
                tabs.append(newTabItem)
                activeTabIndex = tabs.count - 1
                mountTabWebView(newTabItem)
                observeTab(newTabItem)
                updateTabVisibility()
                rebuildTabBar()
                syncToolbarToActiveTab()
                notifyStateChange()
                return popupWV
            }
            if let req = navigationAction.request.url {
                open(url: req)
            }
        }
        return nil
    }

    func webViewDidClose(_ webView: WKWebView) {
        // Automatically close popup tabs (e.g. OAuth flows that call window.close()).
        if let idx = tabs.firstIndex(where: { $0.webView === webView }), tabs.count > 1 {
            _ = closeTab(at: idx, allowCloseSidebar: false)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download); return
        }
        // Only hand off strictly allowlisted external schemes (mailto:, tel:, sms:)
        // on explicit user link activation in the main frame; refuse file: and
        // arbitrary custom URL-handler schemes to prevent drive-by app launches.
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(),
           scheme != "http" && scheme != "https" && scheme != "about" && scheme != "blob" && scheme != "data" {
            let allowedExternalSchemes: Set<String> = ["mailto", "tel", "sms"]
            if scheme != "file",
               allowedExternalSchemes.contains(scheme),
               navigationAction.navigationType == .linkActivated,
               navigationAction.targetFrame?.isMainFrame == true {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel); return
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

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard let window = hostWindow else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.resolvesAliases = true
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    // MARK: - WKDownloadDelegate

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let fm = FileManager.default
        let downloads = (try? fm.url(for: .downloadsDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Downloads")
        let rawName = suggestedFilename.isEmpty ? (download.originalRequest?.url?.lastPathComponent ?? "Download") : suggestedFilename
        let stripped = (rawName as NSString).lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = (stripped.isEmpty || stripped == "." || stripped == ".." || stripped.contains("/") || stripped.contains("\\") || stripped.contains("\0"))
            ? "Download"
            : stripped
        var dest = downloads.appendingPathComponent(name)
        let ext = dest.pathExtension
        let base = dest.deletingPathExtension().lastPathComponent
        var i = 1
        while fm.fileExists(atPath: dest.path) {
            let candidate = ext.isEmpty ? "\(base) (\(i))" : "\(base) (\(i)).\(ext)"
            dest = downloads.appendingPathComponent(candidate); i += 1
        }
        pendingDownloadDests[ObjectIdentifier(download)] = dest
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = pendingDownloadDests.removeValue(forKey: ObjectIdentifier(download)) else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        pendingDownloadDests.removeValue(forKey: ObjectIdentifier(download))
    }
}

/// Bounded streaming URLSessionDataDelegate for agent-initiated downloads.
/// Rejects early on Content-Length > maxBytes and cancels immediately if the
/// streamed body overflows maxBytes, preventing unbounded RAM spikes.
private final class BoundedAgentDownloadDelegate: NSObject, URLSessionDataDelegate {
    private let maxBytes: Int
    private let cookies: [HTTPCookie]
    private var completion: ((Data?, HTTPURLResponse?, String?) -> Void)?
    private var buffer = Data()
    private var httpResponse: HTTPURLResponse?
    private var overflowError: String?
    private weak var session: URLSession?

    init(maxBytes: Int, cookies: [HTTPCookie], completion: @escaping (Data?, HTTPURLResponse?, String?) -> Void) {
        self.maxBytes = maxBytes
        self.cookies = cookies
        self.completion = completion
    }

    /// RFC 6265-aware cookie matcher: enforces Secure on HTTPS-only, distinguishes
    /// host-only vs leading-dot domain cookies, and checks path-prefix boundaries.
    static func cookieHeader(for targetURL: URL, cookies: [HTTPCookie]) -> String? {
        guard let host = targetURL.host?.lowercased(), !host.isEmpty else { return nil }
        let isHttps = targetURL.scheme?.lowercased() == "https"
        let reqPath = targetURL.path.isEmpty ? "/" : targetURL.path
        let matching = cookies.filter { cookie in
            if cookie.isSecure && !isHttps { return false }
            let rawDomain = cookie.domain.lowercased()
            let domain = rawDomain.trimmingCharacters(in: CharacterSet(charactersIn: "."))
            if domain.isEmpty { return false }
            let hostMatch = rawDomain.hasPrefix(".")
                ? (host == domain || host.hasSuffix("." + domain))
                : (host == domain)
            if !hostMatch { return false }
            let cp = cookie.path.isEmpty ? "/" : cookie.path
            if cp == "/" || reqPath == cp { return true }
            if reqPath.hasPrefix(cp) {
                if cp.hasSuffix("/") { return true }
                return reqPath.dropFirst(cp.count).first == "/"
            }
            return false
        }
        guard !matching.isEmpty else { return nil }
        return matching.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    func attach(session: URLSession) {
        self.session = session
    }

    private func finish(data: Data?, response: HTTPURLResponse?, error: String?) {
        guard let cb = completion else { return }
        completion = nil
        session?.finishTasksAndInvalidate()
        cb(data, response, error)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        guard let targetURL = request.url,
              let scheme = targetURL.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            completionHandler(nil)
            return
        }
        var next = request
        next.httpShouldHandleCookies = false
        if let header = Self.cookieHeader(for: targetURL, cookies: cookies) {
            next.setValue(header, forHTTPHeaderField: "Cookie")
        } else {
            next.setValue(nil, forHTTPHeaderField: "Cookie")
        }
        completionHandler(next)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        self.httpResponse = response as? HTTPURLResponse
        let expected = response.expectedContentLength
        if expected > Int64(maxBytes) {
            overflowError = "Download too large: \(expected) bytes exceeds the 25MB cap"
            completionHandler(.cancel)
            return
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if buffer.count + data.count > maxBytes {
            overflowError = "Download too large: exceeds the 25MB cap"
            dataTask.cancel()
            return
        }
        buffer.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let overflow = overflowError {
            finish(data: nil, response: httpResponse, error: overflow)
            return
        }
        if let error = error {
            finish(data: nil, response: httpResponse, error: "Download failed: \(error.localizedDescription)")
            return
        }
        finish(data: buffer, response: httpResponse, error: nil)
    }
}
