import ExpoModulesCore
import UIKit
import WebKit

/// Native iOS/iPadOS Safari/WebKit (`WKWebView`) agentic browser view for Digby.
///
/// Mirrors `macos-app/Sources/Digby/SidebarBrowser.swift`:
///   - Real mobile/residential IP, genuine WebKit TLS/JS fingerprint, persistent
///     local cookies (`WKWebsiteDataStore.default()`), 120fps native touch takeover.
///   - All automation scripts are statically compiled inside this Swift binary;
///     the backend only sends structured declarative action payloads (App Store
///     Guidelines 2.5.2 and 2.5.6 compliant).
///   - Captures native viewport snapshots via `WKWebView.takeSnapshot(with:)`
///     with zero extra permissions.
public final class DigbyBrowserWebView: ExpoView, WKNavigationDelegate, WKUIDelegate {
  static weak var activeInstance: DigbyBrowserWebView?

  let onStateChange = EventDispatcher()
  let onAgentResult = EventDispatcher()
  let onOAuthBlocked = EventDispatcher()

  private(set) var webView: WKWebView!
  private var kvoObservations: [NSKeyValueObservation] = []
  private var pendingNavCompletion: ((Error?) -> Void)?
  private var pendingNavTimeout: DispatchWorkItem?
  private var currentDesktopMode = false
  private var lastReportedOAuthUrl: String?

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    backgroundColor = .systemBackground
    installWebView(preserveUrl: nil)
    DigbyBrowserWebView.activeInstance = self
  }

  deinit {
    kvoObservations.removeAll()
    pendingNavTimeout?.cancel()
    if DigbyBrowserWebView.activeInstance === self {
      DigbyBrowserWebView.activeInstance = nil
    }
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      DigbyBrowserWebView.activeInstance = self
    }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    webView?.frame = bounds
  }

  // MARK: - Setup

  private func installWebView(preserveUrl: URL?) {
    kvoObservations.removeAll()
    pendingNavTimeout?.cancel()
    pendingNavTimeout = nil
    pendingNavCompletion = nil

    if let old = webView {
      old.navigationDelegate = nil
      old.uiDelegate = nil
      old.removeFromSuperview()
    }

    let config = WKWebViewConfiguration()
    config.websiteDataStore = .default()
    config.allowsInlineMediaPlayback = true
    config.defaultWebpagePreferences.preferredContentMode = currentDesktopMode ? .desktop : .mobile

    let wv = WKWebView(frame: bounds, configuration: config)
    wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    wv.navigationDelegate = self
    wv.uiDelegate = self
    wv.allowsBackForwardNavigationGestures = true
    wv.scrollView.contentInsetAdjustmentBehavior = .automatic
    addSubview(wv)
    webView = wv

    observeWebView(wv)
    if let url = preserveUrl {
      wv.load(URLRequest(url: url))
    }
    emitState()
  }

  private func observeWebView(_ wv: WKWebView) {
    kvoObservations.append(wv.observe(\.url, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.emitState() }
    })
    kvoObservations.append(wv.observe(\.title, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.emitState() }
    })
    kvoObservations.append(wv.observe(\.isLoading, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.emitState() }
    })
    kvoObservations.append(wv.observe(\.estimatedProgress, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.emitState() }
    })
    kvoObservations.append(wv.observe(\.canGoBack, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.emitState() }
    })
    kvoObservations.append(wv.observe(\.canGoForward, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.emitState() }
    })
  }

  private func emitState() {
    guard let wv = webView else { return }
    onStateChange([
      "url": wv.url?.absoluteString ?? "",
      "title": wv.title ?? "",
      "loading": wv.isLoading,
      "progress": wv.estimatedProgress,
      "canGoBack": wv.canGoBack,
      "canGoForward": wv.canGoForward,
    ])
  }

  // MARK: - Public Controls

  func setDesktopMode(_ enabled: Bool) {
    guard enabled != currentDesktopMode else { return }
    currentDesktopMode = enabled
    webView?.configuration.defaultWebpagePreferences.preferredContentMode = enabled ? .desktop : .mobile
    if let u = webView?.url {
      webView?.load(URLRequest(url: u))
    }
  }

  func loadUrl(_ raw: String) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let normalized = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
    guard let url = URL(string: normalized),
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https" else { return }
    webView?.load(URLRequest(url: url))
  }

  func goBack() { if webView?.canGoBack == true { webView.goBack() } }
  func goForward() { if webView?.canGoForward == true { webView.goForward() } }
  func reload() { webView?.reload() }
  func stopLoading() { webView?.stopLoading() }

  // MARK: - Agent Action Execution

  func executeAgentAction(cmdId: String, actionJson: String) {
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return }
      guard let data = actionJson.data(using: .utf8),
            let action = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        self.deliverResult(cmdId: cmdId, payload: ["ok": false, "error": "Invalid action JSON."])
        return
      }
      self.runAction(action) { [weak self] payload in
        self?.deliverResult(cmdId: cmdId, payload: payload)
      }
    }
  }

  private func deliverResult(cmdId: String, payload: [String: Any]) {
    let jsonStr: String
    if let data = try? JSONSerialization.data(withJSONObject: payload),
       let str = String(data: data, encoding: .utf8) {
      jsonStr = str
    } else {
      jsonStr = "{\"ok\":false,\"error\":\"Failed to serialize browser result.\"}"
    }
    onAgentResult([
      "cmdId": cmdId,
      "json": jsonStr,
    ])
  }

  private func currentTabsSnapshot() -> [[String: Any]] {
    let url = webView?.url?.absoluteString ?? ""
    let title = webView?.title ?? ""
    return [[
      "index": 0,
      "id": "mobile-main",
      "url": url,
      "title": title,
      "active": true,
      "isLoading": webView?.isLoading ?? false,
    ]]
  }

  private func runAction(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
    let name = (action["name"] as? String) ?? ""
    switch name {
    case "navigate", "new_tab":
      agentNavigate(action, completion: completion)
    case "get_content", "extract":
      let defaultFmt = (name == "extract") ? "text" : "snapshot"
      let format = (action["format"] as? String) ?? defaultFmt
      extractPageContent(format: format, completion: completion)
    case "click":
      agentClick(action, completion: completion)
    case "type":
      agentType(action, completion: completion)
    case "select_option":
      agentSelectOption(action, completion: completion)
    case "press_key":
      agentPressKey(action, completion: completion)
    case "wait":
      let secs = max(0.5, min(10.0, (action["seconds"] as? NSNumber)?.doubleValue ?? 2.0))
      DispatchQueue.main.asyncAfter(deadline: .now() + secs) { [weak self] in
        self?.extractPageContent(format: "snapshot", completion: completion)
      }
    case "scroll":
      agentScroll(action, completion: completion)
    case "screenshot":
      let quality = (action["quality"] as? NSNumber)?.doubleValue ?? 68.0
      agentScreenshot(quality: quality, completion: completion)
    case "ping":
      agentPing(completion: completion)
    case "restart":
      let prevUrl = webView?.url
      installWebView(preserveUrl: prevUrl)
      completion([
        "ok": true,
        "result": [
          "url": prevUrl?.absoluteString ?? "",
          "restarted": true,
          "tabs": currentTabsSnapshot(),
          "activeTabIndex": 0,
        ],
      ])
    case "list_tabs", "switch_tab", "close_tab":
      completion([
        "ok": true,
        "result": [
          "url": webView?.url?.absoluteString ?? "",
          "title": webView?.title ?? "",
          "tabs": currentTabsSnapshot(),
          "activeTabIndex": 0,
        ],
      ])
    case "set_agent_status":
      completion([
        "ok": true,
        "result": ["url": webView?.url?.absoluteString ?? ""],
      ])
    default:
      completion(["ok": false, "error": "Unsupported sidebar browser action: \(name)"])
    }
  }

  private func agentPing(completion: @escaping ([String: Any]) -> Void) {
    var settled = false
    let deadline = DispatchWorkItem { [weak self] in
      guard !settled else { return }
      settled = true
      completion([
        "ok": true,
        "result": [
          "url": self?.webView?.url?.absoluteString ?? "",
          "health": [
            "jsAlive": false,
            "isLoading": self?.webView?.isLoading ?? false,
            "estimatedProgress": self?.webView?.estimatedProgress ?? 0.0,
          ],
        ],
      ])
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 5.0, execute: deadline)
    webView.evaluateJavaScript("Date.now()") { [weak self] _, _ in
      guard !settled else { return }
      settled = true
      deadline.cancel()
      completion([
        "ok": true,
        "result": [
          "url": self?.webView?.url?.absoluteString ?? "",
          "health": [
            "jsAlive": true,
            "isLoading": self?.webView?.isLoading ?? false,
            "estimatedProgress": self?.webView?.estimatedProgress ?? 1.0,
          ],
        ],
      ])
    }
  }

  private func agentNavigate(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
    guard let raw = (action["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !raw.isEmpty else {
      completion(["ok": false, "error": "Missing URL for navigate."])
      return
    }
    let normalized = raw.contains("://") ? raw : "https://\(raw)"
    guard let url = URL(string: normalized),
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https" else {
      completion(["ok": false, "error": "Only http:// and https:// URLs are allowed."])
      return
    }

    finishPendingNav(error: nil)
    waitForNextNavigation(timeoutSec: 18.0) { [weak self] err in
      guard let self = self else { return }
      if let err = err {
        if let current = self.webView.url?.absoluteString, !current.isEmpty, current != "about:blank" {
          self.extractPageContent(format: "snapshot", completion: completion)
        } else {
          completion(["ok": false, "error": "Navigation failed: \(err.localizedDescription)"])
        }
        return
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
        self?.extractPageContent(format: "snapshot", completion: completion)
      }
    }
    webView.load(URLRequest(url: url))
  }

  private func waitForNextNavigation(timeoutSec: TimeInterval, handler: @escaping (Error?) -> Void) {
    pendingNavTimeout?.cancel()
    pendingNavCompletion = handler
    let item = DispatchWorkItem { [weak self] in
      self?.finishPendingNav(error: NSError(
        domain: "DigbyMobileBrowser",
        code: -1001,
        userInfo: [NSLocalizedDescriptionKey: "Page load timed out"]
      ))
    }
    pendingNavTimeout = item
    DispatchQueue.main.asyncAfter(deadline: .now() + timeoutSec, execute: item)
  }

  private func finishPendingNav(error: Error?) {
    pendingNavTimeout?.cancel()
    pendingNavTimeout = nil
    if let cb = pendingNavCompletion {
      pendingNavCompletion = nil
      cb(error)
    }
  }

  private func waitForPossibleNavigationAndExtract(completion: @escaping ([String: Any]) -> Void) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
      guard let self = self else { return }
      if self.webView.isLoading {
        self.waitForNextNavigation(timeoutSec: 12.0) { [weak self] _ in
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
            self?.extractPageContent(format: "snapshot", completion: completion)
          }
        }
      } else {
        self.extractPageContent(format: "snapshot", completion: completion)
      }
    }
  }

  private func extractPageContent(format: String, completion: @escaping ([String: Any]) -> Void) {
    let fmtLiteral = Self.jsStringLiteral(format)
    let js = """
    (function(fmt) {
      const url = location.href || '';
      const title = document.title || '';
      const isVisible = (el) => {
        if (!el || !el.getBoundingClientRect) return false;
        const style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      };
      const shortText = (s, max) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);

      if (fmt === 'html') {
        const raw = document.documentElement ? document.documentElement.outerHTML : '';
        const truncated = raw.length > 12000;
        return JSON.stringify({ url, title, content: raw.slice(0, 12000), truncated });
      }

      const links = [];
      const seenHref = new Set();
      document.querySelectorAll('a[href]').forEach((a) => {
        if (links.length >= 45 || !isVisible(a)) return;
        const href = a.href || '';
        if (!/^https?:/i.test(href) || seenHref.has(href)) return;
        const text = shortText(a.innerText || a.getAttribute('aria-label') || a.title, 100);
        if (!text) return;
        seenHref.add(href);
        links.push({ text, href });
      });

      const bodyText = shortText((document.body && document.body.innerText) ? document.body.innerText : '', 8500);
      if (fmt === 'text') {
        const full = (title ? ('Title: ' + title + '\\n\\n') : '') + bodyText;
        return JSON.stringify({ url, title, content: full.slice(0, 10000), truncated: full.length > 10000, links });
      }

      document.querySelectorAll('[data-digby-ref]').forEach((el) => el.removeAttribute('data-digby-ref'));
      const selector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="tab"], [contenteditable="true"]';
      const nodes = Array.from(document.querySelectorAll(selector));
      const elems = [];
      let idx = 0;
      for (const el of nodes) {
        if (idx >= 100) break;
        if (!isVisible(el)) continue;
        const tag = el.tagName.toLowerCase();
        if (tag === 'input' && (el.type || '').toLowerCase() === 'hidden') continue;
        idx += 1;
        const ref = 'e' + idx;
        el.setAttribute('data-digby-ref', ref);
        const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? ('input[' + (el.type || 'text') + ']') : tag);
        let label = shortText(
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          el.innerText ||
          el.value ||
          el.getAttribute('title') ||
          el.getAttribute('name'),
          80
        );
        if (!label && el.id) {
          const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl) label = shortText(lbl.innerText, 80);
        }
        const idHint = el.id ? (' #' + el.id) : '';
        const hrefHint = (tag === 'a' && el.href) ? (' -> ' + el.href.slice(0, 120)) : '';
        const isPwd = tag === 'input' && (el.type || '').toLowerCase() === 'password';
        const valHint = (!isPwd && (tag === 'input' || tag === 'textarea' || tag === 'select') && el.value)
          ? (' value="' + shortText(el.value, 40) + '"')
          : '';
        elems.push('[' + ref + '] ' + role + (label ? (' "' + label + '"') : '') + idHint + valHint + hrefHint);
      }

      const sections = [];
      if (title) sections.push('Title: ' + title);
      if (elems.length) sections.push('Interactive elements:\\n' + elems.join('\\n'));
      if (bodyText) sections.push('Page text:\\n' + bodyText);
      const combined = sections.join('\\n\\n');
      return JSON.stringify({
        url,
        title,
        content: combined.slice(0, 10000),
        truncated: combined.length > 10000,
        links
      });
    })(\(fmtLiteral));
    """
    webView.evaluateJavaScript(js) { [weak self] value, error in
      guard let self = self else { return }
      if let error = error {
        completion(["ok": false, "error": "Could not read page content: \(error.localizedDescription)"])
        return
      }
      if let jsonStr = value as? String,
         let data = jsonStr.data(using: .utf8),
         var parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
        parsed["tabs"] = self.currentTabsSnapshot()
        parsed["activeTabIndex"] = 0
        completion(["ok": true, "result": parsed])
        return
      }
      completion([
        "ok": true,
        "result": [
          "url": self.webView.url?.absoluteString ?? "",
          "content": "",
          "tabs": self.currentTabsSnapshot(),
          "activeTabIndex": 0,
        ],
      ])
    }
  }

  private func agentClick(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
    let ref = (action["ref"] as? String) ?? ""
    let selector = (action["selector"] as? String) ?? ""
    let elementHint = (action["element"] as? String) ?? ""
    if ref.isEmpty && selector.isEmpty && elementHint.isEmpty {
      completion(["ok": false, "error": "click requires a ref or selector."])
      return
    }

    let js = """
    (function(ref, sel, hint) {
      const isVisible = (el) => {
        if (!el || !el.getBoundingClientRect) return false;
        const s = window.getComputedStyle(el);
        if (!s || s.display === 'none' || s.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      let el = null;
      if (ref) el = document.querySelector('[data-digby-ref="' + CSS.escape(ref) + '"]');
      if (!el && sel) { try { el = document.querySelector(sel); } catch (e) {} }
      const needle = (sel || hint || '').trim().toLowerCase();
      if (!el && needle) {
        const candidates = Array.from(document.querySelectorAll('a, button, input[type="submit"], input[type="button"], [role="button"], [role="link"], [role="tab"], label, [data-digby-ref]'));
        el = candidates.find((c) => {
          if (!isVisible(c)) return false;
          const txt = (c.innerText || c.getAttribute('aria-label') || c.value || c.title || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          return txt === needle;
        }) || candidates.find((c) => {
          if (!isVisible(c)) return false;
          const txt = (c.innerText || c.getAttribute('aria-label') || c.value || c.title || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          return txt.includes(needle);
        }) || null;
      }
      if (!el) return JSON.stringify({ ok: false, error: 'Element not found for ' + (ref || sel || hint) });
      el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      if (typeof el.focus === 'function') el.focus();
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      // Visible tap ripple so the user can follow the agent's action choreography.
      try {
        const ring = document.createElement('div');
        ring.style.cssText = 'position:fixed;left:' + (cx - 18) + 'px;top:' + (cy - 18) + 'px;width:36px;height:36px;border-radius:9999px;border:2.5px solid #2563eb;background:rgba(37,99,235,0.18);pointer-events:none;z-index:2147483647;transition:transform 0.35s ease,opacity 0.35s ease;';
        document.body && document.body.appendChild(ring);
        requestAnimationFrame(() => { ring.style.transform = 'scale(1.5)'; ring.style.opacity = '0'; });
        setTimeout(() => { try { ring.remove(); } catch (e) {} }, 380);
      } catch (e) {}
      const evOpts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
      try {
        el.dispatchEvent(new PointerEvent('pointerdown', evOpts));
        el.dispatchEvent(new MouseEvent('mousedown', evOpts));
        el.dispatchEvent(new PointerEvent('pointerup', evOpts));
        el.dispatchEvent(new MouseEvent('mouseup', evOpts));
      } catch (e) {}
      el.click();
      return JSON.stringify({ ok: true, tag: el.tagName.toLowerCase(), url: location.href });
    })(\(Self.jsStringLiteral(ref)), \(Self.jsStringLiteral(selector)), \(Self.jsStringLiteral(elementHint)));
    """

    webView.evaluateJavaScript(js) { [weak self] value, error in
      guard let self = self else { return }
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
      self.waitForPossibleNavigationAndExtract(completion: completion)
    }
  }

  private func agentType(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
    let ref = (action["ref"] as? String) ?? ""
    let selector = (action["selector"] as? String) ?? ""
    let elementHint = (action["element"] as? String) ?? ""
    let text = (action["text"] as? String) ?? ""
    let clear = (action["clear"] as? Bool) ?? true
    let submit = (action["submit"] as? Bool) ?? false

    let js = """
    (function(ref, sel, hint, text, clear, submit) {
      const isVisible = (el) => {
        if (!el || !el.getBoundingClientRect) return false;
        const s = window.getComputedStyle(el);
        if (!s || s.display === 'none' || s.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      let el = null;
      if (ref) el = document.querySelector('[data-digby-ref="' + CSS.escape(ref) + '"]');
      if (!el && sel) { try { el = document.querySelector(sel); } catch (e) {} }
      const needle = (sel || hint || '').trim().toLowerCase();
      if (!el && needle) {
        const inputs = Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"], [role="textbox"], [role="combobox"]'));
        el = inputs.find((c) => {
          if (!isVisible(c)) return false;
          let labelText = '';
          if (c.id) {
            const l = document.querySelector('label[for="' + CSS.escape(c.id) + '"]');
            if (l) labelText = l.innerText || '';
          }
          const hay = [c.getAttribute('aria-label'), c.getAttribute('placeholder'), c.name, c.id, labelText].filter(Boolean).join(' ').toLowerCase();
          return hay.includes(needle);
        }) || null;
      }
      if (!el && !ref && !sel && !hint && document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) {
        el = document.activeElement;
      }
      if (!el) return JSON.stringify({ ok: false, error: 'Input element not found for ' + (ref || sel || hint) });
      el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      el.focus();

      if (el.isContentEditable) {
        el.textContent = clear ? text : ((el.textContent || '') + text);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      } else {
        const nextVal = clear ? text : ((el.value || '') + text);
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, nextVal);
        else el.value = nextVal;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }

      if (submit) {
        const kd = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
        const kp = new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
        const ku = new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true });
        el.dispatchEvent(kd); el.dispatchEvent(kp); el.dispatchEvent(ku);
        const form = el.form || (el.closest ? el.closest('form') : null);
        if (form) {
          if (typeof form.requestSubmit === 'function') {
            try { form.requestSubmit(); } catch (e) { form.submit(); }
          } else {
            form.submit();
          }
        }
      }
      return JSON.stringify({ ok: true, url: location.href });
    })(\(Self.jsStringLiteral(ref)), \(Self.jsStringLiteral(selector)), \(Self.jsStringLiteral(elementHint)), \(Self.jsStringLiteral(text)), \(clear ? "true" : "false"), \(submit ? "true" : "false"));
    """

    webView.evaluateJavaScript(js) { [weak self] value, error in
      guard let self = self else { return }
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
        self.waitForPossibleNavigationAndExtract(completion: completion)
      } else {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
          self?.extractPageContent(format: "snapshot", completion: completion)
        }
      }
    }
  }

  private func agentSelectOption(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
    let ref = (action["ref"] as? String) ?? ""
    let selector = (action["selector"] as? String) ?? ""
    let value = (action["value"] as? String) ?? ""
    let label = (action["label"] as? String) ?? ""
    let index = (action["index"] as? NSNumber)?.intValue ?? -1

    let js = """
    (function(ref, sel, val, lbl, idx) {
      let el = null;
      if (ref) el = document.querySelector('[data-digby-ref="' + CSS.escape(ref) + '"]');
      if (!el && sel) { try { el = document.querySelector(sel); } catch (e) {} }
      if (!el) return JSON.stringify({ ok: false, error: 'Select element not found.' });
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      el.focus();
      if (el.tagName === 'SELECT') {
        const opts = Array.from(el.options || []);
        let chosen = null;
        if (idx >= 0 && idx < opts.length) chosen = opts[idx];
        if (!chosen && val) chosen = opts.find((o) => o.value === val);
        if (!chosen && lbl) chosen = opts.find((o) => (o.textContent || '').trim().toLowerCase() === lbl.trim().toLowerCase());
        if (!chosen && lbl) chosen = opts.find((o) => (o.textContent || '').trim().toLowerCase().includes(lbl.trim().toLowerCase()));
        if (!chosen) return JSON.stringify({ ok: false, error: 'Option not found in select.' });
        el.value = chosen.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return JSON.stringify({ ok: true, url: location.href });
      }
      el.click();
      return JSON.stringify({ ok: true, url: location.href });
    })(\(Self.jsStringLiteral(ref)), \(Self.jsStringLiteral(selector)), \(Self.jsStringLiteral(value)), \(Self.jsStringLiteral(label)), \(index));
    """

    webView.evaluateJavaScript(js) { [weak self] val, error in
      guard let self = self else { return }
      if let error = error {
        completion(["ok": false, "error": "Select option failed: \(error.localizedDescription)"])
        return
      }
      if let jsonStr = val as? String,
         let data = jsonStr.data(using: .utf8),
         let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
         (parsed["ok"] as? Bool) == false {
        completion(["ok": false, "error": (parsed["error"] as? String) ?? "Option not found."])
        return
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
        self?.extractPageContent(format: "snapshot", completion: completion)
      }
    }
  }

  private func agentPressKey(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
    let key = (action["key"] as? String) ?? ""
    let ref = (action["ref"] as? String) ?? ""
    let selector = (action["selector"] as? String) ?? ""
    if key.isEmpty {
      completion(["ok": false, "error": "press_key requires a key."])
      return
    }
    let js = """
    (function(key, ref, sel) {
      let el = null;
      if (ref) el = document.querySelector('[data-digby-ref="' + CSS.escape(ref) + '"]');
      if (!el && sel) { try { el = document.querySelector(sel); } catch (e) {} }
      el = el || document.activeElement || document.body;
      if (el && typeof el.focus === 'function') el.focus();
      const opts = { key, code: key, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', opts));
      el.dispatchEvent(new KeyboardEvent('keypress', opts));
      el.dispatchEvent(new KeyboardEvent('keyup', opts));
      return JSON.stringify({ ok: true, url: location.href });
    })(\(Self.jsStringLiteral(key)), \(Self.jsStringLiteral(ref)), \(Self.jsStringLiteral(selector)));
    """
    webView.evaluateJavaScript(js) { [weak self] _, error in
      guard let self = self else { return }
      if let error = error {
        completion(["ok": false, "error": "press_key failed: \(error.localizedDescription)"])
        return
      }
      self.waitForPossibleNavigationAndExtract(completion: completion)
    }
  }

  private func agentScroll(_ action: [String: Any], completion: @escaping ([String: Any]) -> Void) {
    let direction = (action["direction"] as? String) ?? "down"
    let amount = (action["amount"] as? NSNumber)?.intValue ?? 0
    let js = """
    (function(dir, amt) {
      const step = amt > 0 ? amt : Math.max(300, Math.round(window.innerHeight * 0.78));
      if (dir === 'top') window.scrollTo(0, 0);
      else if (dir === 'bottom') window.scrollTo(0, document.body.scrollHeight || 999999);
      else if (dir === 'up') window.scrollBy(0, -step);
      else window.scrollBy(0, step);
      return JSON.stringify({ scrollY: Math.round(window.scrollY) });
    })(\(Self.jsStringLiteral(direction)), \(amount));
    """
    webView.evaluateJavaScript(js) { [weak self] _, error in
      guard let self = self else { return }
      if let error = error {
        completion(["ok": false, "error": "Scroll failed: \(error.localizedDescription)"])
        return
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
        self?.extractPageContent(format: "snapshot", completion: completion)
      }
    }
  }

  private func agentScreenshot(quality: Double, completion: @escaping ([String: Any]) -> Void) {
    let config = WKSnapshotConfiguration()
    if webView.bounds.width > 900 {
      config.snapshotWidth = NSNumber(value: 900)
    }
    webView.takeSnapshot(with: config) { [weak self] image, error in
      guard let self = self else { return }
      if let error = error {
        completion(["ok": false, "error": "Snapshot failed: \(error.localizedDescription)"])
        return
      }
      let clampedQ = CGFloat(max(0.3, min(0.95, quality / 100.0)))
      guard let image = image, let jpeg = image.jpegData(compressionQuality: clampedQ) else {
        completion(["ok": false, "error": "Could not encode JPEG snapshot."])
        return
      }
      completion([
        "ok": true,
        "result": [
          "url": self.webView.url?.absoluteString ?? "",
          "screenshotBase64": jpeg.base64EncodedString(),
          "screenshotMime": "image/jpeg",
          "tabs": self.currentTabsSnapshot(),
          "activeTabIndex": 0,
        ],
      ])
    }
  }

  private static func jsStringLiteral(_ s: String) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: [s]),
          let arr = String(data: data, encoding: .utf8),
          arr.count >= 2 else {
      return "\"\""
    }
    return String(arr.dropFirst().dropLast())
  }

  // MARK: - WKNavigationDelegate / WKUIDelegate

  public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    finishPendingNav(error: nil)
    emitState()
    // Detect Google OAuth embedded-webview blocks (`disallowed_useragent`) so the UI
    // can offer an immediate one-tap switch to Digby's Hosted Cloud Browser.
    if let urlStr = webView.url?.absoluteString,
       urlStr.contains("accounts.google.com"),
       urlStr != lastReportedOAuthUrl {
      webView.evaluateJavaScript("document.body ? document.body.innerText.slice(0, 1200) : ''") { [weak self] val, _ in
        guard let self = self, let text = val as? String else { return }
        if text.localizedCaseInsensitiveContains("disallowed_useragent")
          || text.localizedCaseInsensitiveContains("This browser or app may not be secure") {
          self.lastReportedOAuthUrl = urlStr
          self.onOAuthBlocked(["url": urlStr, "provider": "google"])
        }
      }
    }
  }

  public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    let nsErr = error as NSError
    if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
    finishPendingNav(error: error)
    emitState()
  }

  public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    let nsErr = error as NSError
    if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
    finishPendingNav(error: error)
    emitState()
  }

  public func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    // Keep target="_blank" and OAuth popups inside the in-app browser.
    if navigationAction.targetFrame == nil, let reqUrl = navigationAction.request.url {
      webView.load(URLRequest(url: reqUrl))
    }
    return nil
  }

  public func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    if let url = navigationAction.request.url,
       let scheme = url.scheme?.lowercased(),
       scheme != "http" && scheme != "https" && scheme != "about" && scheme != "blob" && scheme != "data" {
      DispatchQueue.main.async {
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
      }
      decisionHandler(.cancel)
      return
    }
    decisionHandler(.allow)
  }
}
