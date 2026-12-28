import Cocoa
import WebKit

/// Dedicated isolated macOS GUI window for zero-Terminal Digby self-host installation,
/// 1-click updates, local server management, and server selection.
///
/// SECURITY BOUNDARY: This controller owns its OWN `WKWebView` loaded strictly from
/// hardcoded local HTML (`about:blank` origin) and cancels every remote navigation.
/// The privileged `digbyLocalSetup` JS bridge is NEVER attached to the main browsing
/// `WKWebView`, so remote websites or OAuth popups can never invoke local installer actions.
final class SelfHostSetupWindowController: NSObject, WKNavigationDelegate, WKScriptMessageHandler, NSWindowDelegate {
    private let window: NSWindow
    private let webView: WKWebView
    private let onOpenServer: (SelfHostManager.LaunchTarget) -> Void
    private var pollTimer: Timer?
    private var isLoaded = false
    private var pendingHighlight: String?

    init(onOpenServer: @escaping (SelfHostManager.LaunchTarget) -> Void) {
        self.onOpenServer = onOpenServer

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()

        let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: 760, height: 680), configuration: config)
        self.webView = wv

        let win = NSWindow(
            contentRect: wv.frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "Digby — Local Server & Setup"
        win.minSize = NSSize(width: 640, height: 560)
        win.isReleasedWhenClosed = false
        win.contentView = wv
        win.center()
        self.window = win

        super.init()
        wv.configuration.userContentController.add(self, name: "digbyLocalSetup")
        wv.navigationDelegate = self
        win.delegate = self
        wv.loadHTMLString(Self.setupHTML, baseURL: nil)
    }

    func show(focusUpdate: Bool = false, focusAdminRecovery: Bool = false) {
        if focusAdminRecovery {
            pendingHighlight = "adminRecovery"
        } else if focusUpdate {
            pendingHighlight = "update"
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        refreshStatus()
        startDockerPollingIfNeeded()
        if isLoaded {
            applyPendingHighlightIfNeeded()
        }
    }

    private func applyPendingHighlightIfNeeded() {
        guard let highlight = pendingHighlight else { return }
        pendingHighlight = nil
        if highlight == "adminRecovery" {
            evalJS("window.__digbySetup && window.__digbySetup.highlightAdminRecovery && window.__digbySetup.highlightAdminRecovery();")
        } else if highlight == "update" {
            evalJS("window.__digbySetup && window.__digbySetup.highlightUpdate && window.__digbySetup.highlightUpdate();")
        }
    }

    func closeWindow() {
        stopPolling()
        window.orderOut(nil)
    }

    func windowWillClose(_ notification: Notification) {
        stopPolling()
    }

    private func startDockerPollingIfNeeded() {
        stopPolling()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 4.0, repeats: true) { [weak self] _ in
            guard let self = self, self.window.isVisible, !SelfHostManager.shared.isBusy else { return }
            self.refreshStatus()
        }
    }

    private func stopPolling() {
        pollTimer?.invalidate()
        pollTimer = nil
    }

    // Strict isolation: block ALL remote navigations inside the privileged setup webview.
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if let url = navigationAction.request.url,
           url.scheme == "about" || url.absoluteString.isEmpty {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoaded = true
        refreshStatus()
        applyPendingHighlightIfNeeded()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "digbyLocalSetup",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        switch action {
        case "refresh":
            let dir = body["installDir"] as? String
            refreshStatus(installDir: dir)

        case "chooseFolder":
            chooseInstallFolder()

        case "startDocker":
            SelfHostManager.shared.startDockerApplication()
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                self?.refreshStatus()
            }

        case "openExternalDownload":
            let target = (body["target"] as? String) ?? ""
            let allowed: [String: String] = [
                "orbstack": "https://orbstack.dev/download",
                "docker": "https://www.docker.com/products/docker-desktop/",
                "releases": "https://github.com/canada-quant/digby/releases",
            ]
            if let urlStr = allowed[target], let url = URL(string: urlStr) {
                NSWorkspace.shared.open(url)
            }

        case "installOrUpdate":
            let dir = (body["installDir"] as? String) ?? DigbyServerConfig.shared.localInstallDirectory
            let email = (body["adminEmail"] as? String) ?? ""
            let password = (body["adminPassword"] as? String) ?? ""
            let lan = (body["lanAccess"] as? Bool) ?? false
            let deployBtn = (body["enableDeployButton"] as? Bool) ?? true
            let autoUpd = (body["enableAutoUpdate"] as? Bool) ?? true
            let stt = (body["enableLocalSTT"] as? Bool) ?? false
            let browser = (body["enableLocalBrowser"] as? Bool) ?? false
            let refreshCompose = (body["refreshCompose"] as? Bool) ?? true

            let opts = SelfHostManager.InstallOptions(
                installDir: dir,
                adminEmail: email,
                adminPassword: password,
                lanAccess: lan,
                enableDeployButton: deployBtn,
                enableAutoUpdate: autoUpd,
                enableLocalSTT: stt,
                enableLocalBrowser: browser,
                refreshCompose: refreshCompose
            )
            SelfHostManager.shared.installOrUpdate(
                options: opts,
                onProgress: { [weak self] ev in
                    self?.sendToUI(type: "progress", payload: ev.toDictionary())
                },
                completion: { [weak self] result in
                    guard let self = self else { return }
                    switch result {
                    case .success(let launchTarget):
                        if launchTarget.needsAdminRecovery {
                            self.sendToUI(type: "needsAdmin", payload: [
                                "message": "Digby is running — create or unlock your Administrator account above to open Model Setup."
                            ])
                            self.refreshStatus(installDir: dir)
                        } else {
                            self.sendToUI(type: "done", payload: ["url": launchTarget.url.absoluteString])
                            self.refreshStatus(installDir: dir)
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) { [weak self] in
                                self?.closeWindow()
                                self?.onOpenServer(launchTarget)
                            }
                        }
                    case .failure(let err):
                        self.sendToUI(type: "error", payload: ["message": err.localizedDescription])
                        self.refreshStatus(installDir: dir)
                    }
                }
            )

        case "createLocalAdmin":
            let dir = (body["installDir"] as? String) ?? DigbyServerConfig.shared.localInstallDirectory
            let email = (body["email"] as? String) ?? ""
            let password = (body["password"] as? String) ?? ""
            SelfHostManager.shared.createLocalAdmin(installDir: dir, email: email, password: password) { [weak self] result in
                guard let self = self else { return }
                switch result {
                case .success(let launchTarget):
                    self.sendToUI(type: "adminReady", payload: [
                        "message": "Administrator account ready — opening Model Setup Wizard…"
                    ])
                    self.refreshStatus(installDir: dir)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                        self?.closeWindow()
                        self?.onOpenServer(launchTarget)
                    }
                case .failure(let err):
                    self.sendToUI(type: "adminError", payload: ["message": err.localizedDescription])
                    self.refreshStatus(installDir: dir)
                }
            }

        case "promoteExistingAdmin":
            let dir = (body["installDir"] as? String) ?? DigbyServerConfig.shared.localInstallDirectory
            let email = (body["email"] as? String) ?? ""
            SelfHostManager.shared.promoteExistingUserToAdmin(installDir: dir, email: email) { [weak self] result in
                guard let self = self else { return }
                switch result {
                case .success(let launchTarget):
                    self.sendToUI(type: "adminReady", payload: [
                        "message": "Administrator access unlocked — opening Setup Wizard (sign in if prompted)…"
                    ])
                    self.refreshStatus(installDir: dir)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                        self?.closeWindow()
                        self?.onOpenServer(launchTarget)
                    }
                case .failure(let err):
                    self.sendToUI(type: "adminError", payload: ["message": err.localizedDescription])
                    self.refreshStatus(installDir: dir)
                }
            }

        case "controlStack":
            let cmd = (body["command"] as? String) ?? ""
            let dir = body["installDir"] as? String
            SelfHostManager.shared.controlStack(action: cmd, installDir: dir) { [weak self] result in
                switch result {
                case .success(let msg):
                    self?.sendToUI(type: "toast", payload: ["message": msg, "kind": "ok"])
                case .failure(let err):
                    self?.sendToUI(type: "toast", payload: ["message": err.localizedDescription, "kind": "error"])
                }
                self?.refreshStatus(installDir: dir)
            }

        case "toggleAutoUpdate":
            let enabled = (body["enabled"] as? Bool) ?? true
            let dir = body["installDir"] as? String
            SelfHostManager.shared.setAutoUpdateEnabled(enabled, installDir: dir) { [weak self] result in
                switch result {
                case .success(let msg):
                    self?.sendToUI(type: "toast", payload: ["message": msg, "kind": "ok"])
                case .failure(let err):
                    self?.sendToUI(type: "toast", payload: ["message": err.localizedDescription, "kind": "error"])
                }
                self?.refreshStatus(installDir: dir)
            }

        case "toggleDeployButton":
            let enabled = (body["enabled"] as? Bool) ?? true
            let dir = body["installDir"] as? String
            SelfHostManager.shared.setDeployButtonEnabled(enabled, installDir: dir) { [weak self] result in
                switch result {
                case .success(let msg):
                    self?.sendToUI(type: "toast", payload: ["message": msg, "kind": "ok"])
                case .failure(let err):
                    self?.sendToUI(type: "toast", payload: ["message": err.localizedDescription, "kind": "error"])
                }
                self?.refreshStatus(installDir: dir)
            }

        case "openFolder":
            let dir = body["installDir"] as? String
            SelfHostManager.shared.openInstallFolderInFinder(installDir: dir)

        case "openLocal":
            let port = (body["port"] as? Int) ?? 8080
            let adminKnown = (body["adminKnown"] as? Bool) ?? false
            let hasAdmin = (body["hasAdmin"] as? Bool) ?? true
            let userCount = (body["userCount"] as? Int) ?? 0
            let urlStr = "http://localhost:\(port)"
            DigbyServerConfig.shared.setServerOrigin(urlStr)
            let path: String
            if adminKnown && !hasAdmin {
                path = userCount > 0 ? "/setup" : "/login?signup=true&redirect=/setup"
            } else {
                path = "/"
            }
            if let url = URL(string: "\(urlStr)\(path)") {
                closeWindow()
                onOpenServer(SelfHostManager.LaunchTarget(url: url, session: nil))
            }

        case "connectRemote":
            let raw = (body["url"] as? String) ?? ""
            guard DigbyServerConfig.shared.setServerOrigin(raw) else {
                sendToUI(type: "toast", payload: [
                    "message": "Enter a valid https:// URL (or http://localhost:8080 for local).",
                    "kind": "error",
                ])
                return
            }
            closeWindow()
            onOpenServer(SelfHostManager.LaunchTarget(url: DigbyServerConfig.shared.homeURL, session: nil))

        case "useCloud":
            DigbyServerConfig.shared.setServerOrigin(nil)
            closeWindow()
            onOpenServer(SelfHostManager.LaunchTarget(url: DigbyServerConfig.shared.homeURL, session: nil))

        default:
            break
        }
    }

    private func chooseInstallFolder() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Choose Folder"
        panel.message = "Select where Digby stores its .env, compose file, and update logs"
        panel.directoryURL = URL(fileURLWithPath: DigbyServerConfig.shared.localInstallDirectory)
            .deletingLastPathComponent()
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            DigbyServerConfig.shared.localInstallDirectory = url.path
            self?.refreshStatus(installDir: url.path)
        }
    }

    func refreshStatus(installDir: String? = nil) {
        SelfHostManager.shared.probeStatus(installDir: installDir) { [weak self] status in
            self?.sendToUI(type: "status", payload: status.toDictionary())
        }
    }

    private func sendToUI(type: String, payload: [String: Any]) {
        let envelope: [String: Any] = ["type": type, "payload": payload]
        guard let data = try? JSONSerialization.data(withJSONObject: envelope),
              let json = String(data: data, encoding: .utf8) else { return }
        evalJS("window.__digbySetup && window.__digbySetup.onNative(\(json));")
    }

    private func evalJS(_ script: String) {
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    // MARK: - Embedded Swiss-Clean GUI Installer HTML

    private static let setupHTML = """
    <!doctype html>
    <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Digby Self-Host Setup</title>
      <style>
        :root {
          --bg: #ffffff; --surface: #f7f7f8; --border: #e5e5e7; --text: #111113; --muted: #66666e;
          --accent: #111113; --accent-fg: #ffffff; --ok: #15803d; --ok-bg: #dcfce7;
          --warn: #b45309; --warn-bg: #fef3c7; --err: #b91c1c; --err-bg: #fee2e2;
        }
        @media (prefers-color-scheme: dark) {
          :root {
            --bg: #111113; --surface: #1b1b1f; --border: #2c2c32; --text: #f5f5f7; --muted: #9a9aa6;
            --accent: #f5f5f7; --accent-fg: #111113; --ok: #4ade80; --ok-bg: rgba(34,197,94,0.14);
            --warn: #fbbf24; --warn-bg: rgba(245,158,11,0.14); --err: #f87171; --err-bg: rgba(239,68,68,0.14);
          }
        }
        * { box-sizing: border-box; }
        body {
          margin: 0; padding: 24px 28px 28px;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
          background: var(--bg); color: var(--text); font-size: 13.5px; line-height: 1.45;
          -webkit-font-smoothing: antialiased; user-select: none;
        }
        .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
        .brand { display: flex; align-items: center; gap: 10px; }
        .brand h1 { margin: 0; font-size: 19px; font-weight: 650; letter-spacing: -0.02em; }
        .brand p { margin: 2px 0 0; font-size: 12.5px; color: var(--muted); }
        .pill {
          display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
          border-radius: 999px; font-size: 11.5px; font-weight: 550; border: 1px solid var(--border);
          background: var(--surface); color: var(--muted);
        }
        .pill.ok { color: var(--ok); background: var(--ok-bg); border-color: transparent; }
        .pill.warn { color: var(--warn); background: var(--warn-bg); border-color: transparent; }
        .pill.err { color: var(--err); background: var(--err-bg); border-color: transparent; }
        .card {
          background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
          padding: 16px 18px; margin-bottom: 14px;
        }
        .card h2 { margin: 0 0 6px; font-size: 14px; font-weight: 620; }
        .muted { color: var(--muted); font-size: 12.5px; margin: 0; }
        .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
        .field { margin-top: 12px; }
        .field label { display: block; font-size: 12px; font-weight: 550; color: var(--muted); margin-bottom: 5px; }
        .input-row { display: flex; gap: 8px; }
        input[type="text"], input[type="email"], input[type="password"] {
          flex: 1; min-width: 0; height: 34px; padding: 0 11px; border-radius: 9px;
          border: 1px solid var(--border); background: var(--bg); color: var(--text);
          font-size: 13px; outline: none;
        }
        input:focus { border-color: var(--text); }
        .card.warn-card {
          border-color: var(--warn); background: var(--warn-bg);
        }
        .card.warn-card h2 { color: var(--warn); }
        .promote-list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
        .promote-row {
          display: flex; align-items: center; justify-content: space-between; gap: 10px;
          padding: 8px 10px; border-radius: 10px; background: var(--bg); border: 1px solid var(--border);
        }
        .promote-row span { font-size: 12.5px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; }
        .field-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 8px; }
        .meta-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-top: 10px; }
        .checks { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
        .check { display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; cursor: pointer; }
        .check input { margin-top: 2px; }
        .btn {
          height: 34px; padding: 0 14px; border-radius: 9px; border: 1px solid var(--border);
          background: var(--bg); color: var(--text); font-size: 12.5px; font-weight: 560;
          cursor: pointer; display: inline-flex; align-items: center; gap: 6px; transition: opacity .15s;
        }
        .btn:hover:not(:disabled) { opacity: 0.85; }
        .btn:disabled { opacity: 0.45; cursor: default; }
        .btn.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
        .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
        .steps { list-style: none; margin: 10px 0 0; padding: 0; display: flex; flex-direction: column; gap: 7px; }
        .steps li { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--muted); }
        .steps li.active { color: var(--text); font-weight: 560; }
        .steps li.done { color: var(--ok); }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--border); flex-shrink: 0; }
        .steps li.active .dot { background: var(--text); }
        .steps li.done .dot { background: var(--ok); }
        pre.log {
          margin: 10px 0 0; padding: 10px; border-radius: 9px; background: var(--bg);
          border: 1px solid var(--border); font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: 11px; max-height: 130px; overflow-y: auto; white-space: pre-wrap;
          color: var(--muted); user-select: text;
        }
        .toast {
          margin-bottom: 12px; padding: 9px 12px; border-radius: 10px; font-size: 12.5px;
          display: none;
        }
        .toast.ok { display: block; background: var(--ok-bg); color: var(--ok); }
        .toast.error { display: block; background: var(--err-bg); color: var(--err); }
        .meta-box { background: var(--bg); border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; }
        .meta-box .k { font-size: 11px; color: var(--muted); }
        .meta-box .v { font-size: 12.5px; font-weight: 600; margin-top: 2px; }
        .hidden { display: none !important; }
      </style>
    </head>
    <body>
      <div class="header">
        <div class="brand">
          <div>
            <h1>Digby Self-Hosted for Mac</h1>
            <p>Install, run, and update your private Digby server — zero Terminal required.</p>
          </div>
        </div>
        <span id="statusPill" class="pill">Checking…</span>
      </div>

      <div id="toast" class="toast"></div>

      <!-- Docker Preflight Card -->
      <div class="card" id="dockerCard">
        <div class="row">
          <div>
            <h2 id="dockerTitle">Checking Docker…</h2>
            <p class="muted" id="dockerDesc">Looking for OrbStack, Docker Desktop, or Rancher Desktop on this Mac.</p>
          </div>
          <div id="dockerBtns" style="display:flex;gap:6px;"></div>
        </div>
      </div>

      <!-- First-Admin Recovery Card (shown whenever local server is healthy with 0 admins) -->
      <div class="card warn-card hidden" id="adminRecoveryCard">
        <div class="row">
          <h2>Administrator Account Needed</h2>
          <span class="pill warn">Unlocks Model Setup</span>
        </div>
        <p class="muted" id="adminRecoveryDesc">Your local Digby server has no administrator account yet, so model endpoints and settings are locked. Create or unlock an Admin account below to open the Setup Wizard immediately.</p>

        <div id="promoteSection" class="hidden">
          <div class="field"><label>Unlock an existing local account as Admin</label></div>
          <div id="promoteList" class="promote-list"></div>
        </div>

        <div class="field">
          <label for="recoveryEmail" id="recoveryFormLabel">Create Administrator account</label>
          <div class="field-grid">
            <input id="recoveryEmail" type="email" placeholder="you@example.com" autocomplete="email" />
            <input id="recoveryPassword" type="password" placeholder="Password (min 8 characters)" autocomplete="new-password" />
          </div>
        </div>
        <div class="actions">
          <button class="btn primary" id="createAdminBtn">Create Admin &amp; Set Up Models</button>
        </div>
      </div>

      <!-- Local Install / Manage Card -->
      <div class="card" id="localCard">
        <div class="row">
          <h2 id="localHeading">Local Digby Server</h2>
          <span id="releaseBadge" class="pill hidden"></span>
        </div>
        <p class="muted" id="localSubtitle">Sets up Digby from published Apple Silicon / Intel images with unique local secrets and 1-click updates built in.</p>

        <div id="existingMeta" class="meta-grid hidden">
          <div class="meta-box"><div class="k">Running Build</div><div class="v" id="metaRev">—</div></div>
          <div class="meta-box"><div class="k">Admin Account</div><div class="v" id="metaAdmin">—</div></div>
          <div class="meta-box"><div class="k">1-Click UI Updates</div><div class="v" id="metaDeployBtn">—</div></div>
          <div class="meta-box"><div class="k">Nightly Auto-Update</div><div class="v" id="metaAuto">—</div></div>
        </div>

        <div class="field">
          <label for="installDir">Install folder</label>
          <div class="input-row">
            <input id="installDir" type="text" readonly />
            <button class="btn" id="chooseFolderBtn">Choose…</button>
            <button class="btn" id="openFolderBtn">Finder</button>
          </div>
        </div>

        <div class="field" id="emailField">
          <label for="adminEmail">Create Administrator account (recommended — unlocks Model Setup immediately)</label>
          <div class="input-row">
            <input id="adminEmail" type="email" placeholder="you@example.com" autocomplete="email" />
          </div>
          <div class="field-grid">
            <input id="adminPassword" type="password" placeholder="Admin password (min 8 chars)" autocomplete="new-password" />
            <input id="adminPasswordConfirm" type="password" placeholder="Confirm password" autocomplete="new-password" />
          </div>
          <p class="muted" style="margin-top:5px;">Leave password blank if you prefer to sign up in the app after install (first local signup becomes Admin).</p>
        </div>

        <div class="checks">
          <label class="check">
            <input type="checkbox" id="chkDeployBtn" checked />
            <span><strong>Enable 1-click updates inside Digby</strong> — unlocks the in-app Update button (macOS LaunchAgent).</span>
          </label>
          <label class="check">
            <input type="checkbox" id="chkAutoUpdate" checked />
            <span><strong>Automatic nightly updates (4:00 AM)</strong> — pulls new releases automatically and restarts only when changed.</span>
          </label>
          <label class="check" id="sttRow">
            <input type="checkbox" id="chkSTT" />
            <span id="sttLabel">Include optional local CPU Speech-to-Text (~3–4 GB Docker RAM).</span>
          </label>
          <label class="check" id="browserRow">
            <input type="checkbox" id="chkBrowser" />
            <span id="browserLabel"><strong>Include local container browser</strong> — runs a self-hosted Chromium container (<code>--profile browser</code>) for background/headless browser tasks when the Mac sidebar browser is closed.</span>
          </label>
        </div>

        <div class="actions">
          <button class="btn primary" id="primaryBtn" disabled>Install &amp; Start Digby</button>
          <button class="btn hidden" id="openLocalBtn">Open Local Digby</button>
          <button class="btn hidden" id="restartBtn">Restart</button>
          <button class="btn hidden" id="stopBtn">Stop</button>
        </div>
      </div>

      <!-- Progress Card -->
      <div class="card hidden" id="progressCard">
        <h2 id="progressTitle">Working…</h2>
        <p class="muted" id="progressDetail">Please keep this window open until Digby comes online.</p>
        <ul class="steps" id="stepList">
          <li data-step="1"><span class="dot"></span>Checking Docker &amp; install folder</li>
          <li data-step="2"><span class="dot"></span>Downloading Digby stack files</li>
          <li data-step="3"><span class="dot"></span>Configuring local secrets &amp; settings</li>
          <li data-step="4"><span class="dot"></span>Enabling 1-click updates &amp; LaunchAgents</li>
          <li data-step="5"><span class="dot"></span>Downloading Digby container images</li>
          <li data-step="6"><span class="dot"></span>Starting Digby &amp; waiting for health</li>
        </ul>
        <pre class="log" id="logBox"></pre>
      </div>

      <!-- Remote / Cloud Alternative -->
      <div class="card">
        <h2>Or connect to an existing server</h2>
        <div class="input-row" style="margin-top:8px;">
          <input id="remoteUrl" type="text" placeholder="https://digby.yourdomain.com or http://localhost:8080" />
          <button class="btn" id="connectRemoteBtn">Connect</button>
          <button class="btn" id="useCloudBtn">Digby Cloud</button>
        </div>
      </div>

      <script>
        const post = (msg) => window.webkit.messageHandlers.digbyLocalSetup.postMessage(msg);
        const $ = (id) => document.getElementById(id);
        let latestStatus = null;
        let pendingFocusAdminRecovery = false;
        let optionalChecksHydrated = false;

        function showToast(message, kind) {
          const t = $('toast');
          t.textContent = message;
          t.className = 'toast ' + (kind === 'error' ? 'error' : 'ok');
        }
        function clearToast() { $('toast').className = 'toast'; }

        function renderStatus(s) {
          latestStatus = s;
          $('installDir').value = s.installDir || '';

          const pill = $('statusPill');
          if (s.isBusy) {
            pill.textContent = 'Updating…'; pill.className = 'pill warn';
          } else if (s.stackHealthy) {
            pill.textContent = 'Running · Healthy'; pill.className = 'pill ok';
          } else if (s.stackRunning) {
            pill.textContent = 'Starting…'; pill.className = 'pill warn';
          } else if (s.composeInstalled) {
            pill.textContent = 'Installed · Stopped'; pill.className = 'pill';
          } else {
            pill.textContent = 'Ready to Install'; pill.className = 'pill';
          }

          if (s.latestReleaseTag) {
            const rb = $('releaseBadge');
            rb.textContent = 'Latest release: ' + s.latestReleaseTag;
            rb.classList.remove('hidden');
          }

          // Docker preflight
          const btns = $('dockerBtns');
          btns.innerHTML = '';
          if (s.dockerRunning) {
            $('dockerTitle').textContent = s.dockerProvider + ' is running';
            $('dockerDesc').textContent = s.dockerMemoryGB > 0
              ? 'Ready to run Digby (' + s.dockerMemoryGB + ' GB RAM allocated to Docker).'
              : 'Ready to run Digby containers.';
          } else if (s.dockerInstalled) {
            $('dockerTitle').textContent = s.dockerProvider + ' is not started yet';
            $('dockerDesc').textContent = 'Start Docker first so Digby can pull and launch its containers.';
            const b = document.createElement('button');
            b.className = 'btn primary'; b.textContent = 'Start ' + s.dockerProvider;
            b.onclick = () => post({ action: 'startDocker' });
            btns.appendChild(b);
          } else {
            $('dockerTitle').textContent = 'Docker runtime required';
            $('dockerDesc').textContent = 'Install OrbStack (lightweight, fastest on Apple Silicon) or Docker Desktop, then open it.';
            const b1 = document.createElement('button');
            b1.className = 'btn primary'; b1.textContent = 'Get OrbStack';
            b1.onclick = () => post({ action: 'openExternalDownload', target: 'orbstack' });
            const b2 = document.createElement('button');
            b2.className = 'btn'; b2.textContent = 'Get Docker Desktop';
            b2.onclick = () => post({ action: 'openExternalDownload', target: 'docker' });
            btns.appendChild(b1); btns.appendChild(b2);
          }

          const installed = !!(s.composeInstalled && s.envInstalled);
          if (!optionalChecksHydrated) {
            optionalChecksHydrated = true;
            if (s.sttEnabled) $('chkSTT').checked = true;
            if (s.browserEnabled) $('chkBrowser').checked = true;
          }
          if (installed && !s.isBusy) {
            $('chkDeployBtn').checked = !!s.deployButtonEnabled;
            $('chkAutoUpdate').checked = !!s.autoUpdateEnabled;
          }
          $('chkDeployBtn').disabled = !!s.isBusy;
          $('chkAutoUpdate').disabled = !!s.isBusy;
          if (s.dockerMemoryGB > 0 && s.dockerMemoryGB < 4) {
            $('chkSTT').checked = false;
            $('chkSTT').disabled = true;
            $('sttLabel').textContent = 'Local CPU Speech-to-Text skipped (Docker has ' + s.dockerMemoryGB + ' GB RAM; needs 4+ GB).';
          } else {
            $('chkSTT').disabled = false;
          }

          const needsAdminRecovery = !!(s.stackHealthy && s.adminKnown && !s.hasAdmin);
          $('adminRecoveryCard').classList.toggle('hidden', !needsAdminRecovery);
          if (needsAdminRecovery) {
            const list = $('promoteList');
            list.innerHTML = '';
            const emails = Array.isArray(s.nonAdminEmails) ? s.nonAdminEmails : [];
            $('promoteSection').classList.toggle('hidden', emails.length === 0);
            $('recoveryFormLabel').textContent = emails.length > 0
              ? 'Or create a new Administrator account'
              : 'Create your Administrator account';
            emails.forEach((em) => {
              const row = document.createElement('div');
              row.className = 'promote-row';
              const span = document.createElement('span');
              span.textContent = em;
              const btn = document.createElement('button');
              btn.className = 'btn primary';
              btn.textContent = 'Make Admin & Set Up Models';
              btn.disabled = !!s.isBusy;
              btn.onclick = () => {
                clearToast();
                btn.disabled = true;
                post({ action: 'promoteExistingAdmin', installDir: $('installDir').value, email: em });
              };
              row.appendChild(span);
              row.appendChild(btn);
              list.appendChild(row);
            });
            $('createAdminBtn').disabled = !!s.isBusy;
            if (pendingFocusAdminRecovery) {
              pendingFocusAdminRecovery = false;
              $('adminRecoveryCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          }

          $('existingMeta').classList.toggle('hidden', !installed);
          $('emailField').classList.toggle('hidden', installed);
          $('openLocalBtn').classList.toggle('hidden', !s.stackHealthy);
          $('restartBtn').classList.toggle('hidden', !s.stackRunning);
          $('stopBtn').classList.toggle('hidden', !s.stackRunning);

          if (installed) {
            $('localHeading').textContent = 'Manage & Update Local Digby';
            $('localSubtitle').textContent = 'Existing install detected — your .env, models, and chats stay untouched.';
            $('metaRev').textContent = s.runningRevision || (s.stackRunning ? 'running' : 'stopped');
            $('metaAdmin').textContent = !s.adminKnown ? '—' : (s.hasAdmin ? 'Configured' : 'Needed');
            $('metaDeployBtn').textContent = s.deployButtonEnabled ? 'Enabled' : 'Off';
            $('metaAuto').textContent = s.autoUpdateEnabled ? 'Nightly 04:00' : 'Off';
            $('primaryBtn').textContent = !s.deployButtonEnabled
              ? 'Update Digby & Enable 1-Click Updates'
              : (s.latestReleaseTag ? 'Update Digby to ' + s.latestReleaseTag : 'Update Local Digby Now');
          } else {
            $('localHeading').textContent = 'Install Digby on This Mac';
            $('localSubtitle').textContent = 'Downloads published images, generates unique secrets locally, and turns on 1-click updates automatically.';
            $('primaryBtn').textContent = 'Install & Start Digby';
          }

          $('primaryBtn').disabled = !s.dockerRunning || s.isBusy;
          $('restartBtn').disabled = s.isBusy;
          $('stopBtn').disabled = s.isBusy;
        }

        function renderProgress(p) {
          $('progressCard').classList.remove('hidden');
          $('progressTitle').textContent = p.label || 'Working…';
          if (p.detail) $('progressDetail').textContent = p.detail;
          document.querySelectorAll('#stepList li').forEach((li) => {
            const n = Number(li.dataset.step);
            li.className = n < p.step ? 'done' : (n === p.step ? 'active' : '');
          });
          if (p.logLine) {
            const box = $('logBox');
            box.textContent += p.logLine + '\\n';
            box.scrollTop = box.scrollHeight;
          }
        }

        $('chooseFolderBtn').onclick = () => post({ action: 'chooseFolder' });
        $('openFolderBtn').onclick = () => post({ action: 'openFolder', installDir: $('installDir').value });
        $('chkAutoUpdate').onchange = () => {
          const installed = !!(latestStatus && latestStatus.composeInstalled && latestStatus.envInstalled);
          if (!installed) return;
          clearToast();
          $('chkAutoUpdate').disabled = true;
          post({ action: 'toggleAutoUpdate', enabled: $('chkAutoUpdate').checked, installDir: $('installDir').value });
        };
        $('chkDeployBtn').onchange = () => {
          const installed = !!(latestStatus && latestStatus.composeInstalled && latestStatus.envInstalled);
          if (!installed) return;
          clearToast();
          $('chkDeployBtn').disabled = true;
          post({ action: 'toggleDeployButton', enabled: $('chkDeployBtn').checked, installDir: $('installDir').value });
        };
        $('primaryBtn').onclick = () => {
          clearToast();
          const installed = !!(latestStatus && latestStatus.composeInstalled && latestStatus.envInstalled);
          const email = installed ? '' : ($('adminEmail').value || '').trim();
          const pw = installed ? '' : ($('adminPassword').value || '');
          const pw2 = installed ? '' : ($('adminPasswordConfirm').value || '');
          if (pw) {
            if (!email || !email.includes('@')) {
              showToast('Enter a valid administrator email address along with your password.', 'error');
              return;
            }
            if (pw.length < 8) {
              showToast('Administrator password must be at least 8 characters.', 'error');
              return;
            }
            if (pw2 && pw !== pw2) {
              showToast('Administrator passwords do not match.', 'error');
              return;
            }
          }
          $('logBox').textContent = '';
          $('progressCard').classList.remove('hidden');
          $('primaryBtn').disabled = true;
          post({
            action: 'installOrUpdate',
            installDir: $('installDir').value,
            adminEmail: email,
            adminPassword: pw,
            lanAccess: false,
            enableDeployButton: $('chkDeployBtn').checked,
            enableAutoUpdate: $('chkAutoUpdate').checked,
            enableLocalSTT: $('chkSTT').checked,
            enableLocalBrowser: $('chkBrowser').checked,
            refreshCompose: true,
          });
        };
        $('createAdminBtn').onclick = () => {
          clearToast();
          const email = ($('recoveryEmail').value || '').trim();
          const pw = ($('recoveryPassword').value || '');
          if (!email || !email.includes('@')) {
            showToast('Enter a valid administrator email address.', 'error');
            return;
          }
          if (pw.length < 8) {
            showToast('Administrator password must be at least 8 characters.', 'error');
            return;
          }
          $('createAdminBtn').disabled = true;
          post({
            action: 'createLocalAdmin',
            installDir: $('installDir').value,
            email,
            password: pw,
          });
        };
        $('openLocalBtn').onclick = () => post({
          action: 'openLocal',
          port: latestStatus ? latestStatus.port : 8080,
          adminKnown: latestStatus ? !!latestStatus.adminKnown : false,
          hasAdmin: latestStatus ? !!latestStatus.hasAdmin : true,
          userCount: latestStatus ? (latestStatus.userCount || 0) : 0,
        });
        $('restartBtn').onclick = () => post({ action: 'controlStack', command: 'restart', installDir: $('installDir').value });
        $('stopBtn').onclick = () => post({ action: 'controlStack', command: 'stop', installDir: $('installDir').value });
        $('connectRemoteBtn').onclick = () => post({ action: 'connectRemote', url: $('remoteUrl').value });
        $('useCloudBtn').onclick = () => post({ action: 'useCloud' });

        window.__digbySetup = {
          onNative(msg) {
            if (!msg) return;
            if (msg.type === 'status') renderStatus(msg.payload);
            else if (msg.type === 'progress') renderProgress(msg.payload);
            else if (msg.type === 'done') {
              document.querySelectorAll('#stepList li').forEach((li) => { li.className = 'done'; });
              $('progressTitle').textContent = 'Digby is ready!';
              $('progressDetail').textContent = 'Opening your local Digby workspace…';
              showToast('Digby is running and healthy!', 'ok');
            } else if (msg.type === 'needsAdmin') {
              document.querySelectorAll('#stepList li').forEach((li) => { li.className = 'done'; });
              $('progressTitle').textContent = 'Digby is running — Admin setup required';
              $('progressDetail').textContent = 'Create or unlock your Administrator account above to open the Model Setup Wizard.';
              showToast(msg.payload.message || 'Create or unlock an Administrator account above.', 'ok');
              window.__digbySetup.highlightAdminRecovery();
            } else if (msg.type === 'error') {
              showToast(msg.payload.message || 'Operation failed', 'error');
              $('primaryBtn').disabled = false;
            } else if (msg.type === 'adminReady') {
              showToast(msg.payload.message || 'Administrator account ready!', 'ok');
            } else if (msg.type === 'adminError') {
              showToast(msg.payload.message || 'Could not configure administrator account', 'error');
              $('createAdminBtn').disabled = false;
            } else if (msg.type === 'toast') {
              showToast(msg.payload.message, msg.payload.kind);
            }
          },
          highlightUpdate() {
            $('localCard').scrollIntoView({ behavior: 'smooth' });
          },
          highlightAdminRecovery() {
            pendingFocusAdminRecovery = true;
            const card = $('adminRecoveryCard');
            if (card && !card.classList.contains('hidden')) {
              pendingFocusAdminRecovery = false;
              card.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          },
        };

        post({ action: 'refresh' });
      </script>
    </body>
    </html>
    """
}
