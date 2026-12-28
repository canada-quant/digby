package ai.digby.nativebridge

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.lang.ref.WeakReference
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Native Android `android.webkit.WebView` agentic browser view for Digby.
 *
 * Parity twin of `ios/DigbyBrowserWebView.swift`:
 *   - Real mobile/residential IP, persistent on-device cookies (`CookieManager`),
 *     native touch scrolling & takeover.
 *   - All DOM automation scripts are compiled statically inside this APK
 *     (the backend only sends structured declarative actions).
 *   - Uses zero AccessibilityService permissions (100% Google Play compliant).
 */
class DigbyBrowserWebView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {

  private val onStateChange by EventDispatcher()
  private val onAgentResult by EventDispatcher()
  private val onOAuthBlocked by EventDispatcher()

  private val mainHandler = Handler(Looper.getMainLooper())
  private var webView: WebView? = null
  private var defaultUserAgent: String = ""
  private var desktopMode: Boolean = false
  private var isPageLoading: Boolean = false
  private var estimatedProgress: Double = 0.0
  private var lastReportedOAuthUrl: String? = null

  private var pendingNavCompletion: ((String?) -> Unit)? = null
  private var pendingNavTimeout: Runnable? = null

  init {
    installWebView(preserveUrl = null)
    activeInstanceRef = WeakReference(this)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    activeInstanceRef = WeakReference(this)
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    clearPendingNav()
    if (activeInstanceRef?.get() === this) {
      activeInstanceRef = null
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun installWebView(preserveUrl: String?) {
    clearPendingNav()
    webView?.let { old ->
      removeView(old)
      try { old.destroy() } catch (_: Throwable) {}
    }

    val wv = WebView(context).apply {
      layoutParams = LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
      settings.javaScriptEnabled = true
      settings.domStorageEnabled = true
      settings.databaseEnabled = true
      settings.loadWithOverviewMode = true
      settings.useWideViewPort = true
      settings.builtInZoomControls = true
      settings.displayZoomControls = false
      settings.setSupportMultipleWindows(false)
      settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
      defaultUserAgent = settings.userAgentString
      if (desktopMode) {
        settings.userAgentString = DESKTOP_UA
      }

      CookieManager.getInstance().setAcceptCookie(true)
      CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)

      webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
          val uri = request?.url ?: return false
          val scheme = uri.scheme?.lowercase() ?: ""
          if (scheme != "http" && scheme != "https" && scheme != "about" && scheme != "blob" && scheme != "data") {
            try {
              val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
              }
              context.startActivity(intent)
            } catch (_: Throwable) {}
            return true
          }
          return false
        }

        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
          isPageLoading = true
          estimatedProgress = 0.1
          emitState()
        }

        override fun onPageFinished(view: WebView?, url: String?) {
          isPageLoading = false
          estimatedProgress = 1.0
          CookieManager.getInstance().flush()
          finishPendingNav(null)
          emitState()

          if (url != null && url.contains("accounts.google.com") && url != lastReportedOAuthUrl) {
            view?.evaluateJavascript("document.body ? document.body.innerText.slice(0, 1200) : ''") { raw ->
              val txt = decodeJsString(raw) ?: return@evaluateJavascript
              if (txt.contains("disallowed_useragent", ignoreCase = true) ||
                txt.contains("This browser or app may not be secure", ignoreCase = true)) {
                lastReportedOAuthUrl = url
                onOAuthBlocked(mapOf("url" to url, "provider" to "google"))
              }
            }
          }
        }

        override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
          if (request?.isForMainFrame == true) {
            isPageLoading = false
            finishPendingNav(error?.description?.toString() ?: "Navigation failed")
            emitState()
          }
        }
      }

      webChromeClient = object : WebChromeClient() {
        override fun onProgressChanged(view: WebView?, newProgress: Int) {
          estimatedProgress = max(0.0, min(1.0, newProgress / 100.0))
          isPageLoading = newProgress < 100
          emitState()
        }

        override fun onReceivedTitle(view: WebView?, title: String?) {
          emitState()
        }
      }
    }

    addView(wv)
    webView = wv
    if (!preserveUrl.isNullOrBlank()) {
      wv.loadUrl(preserveUrl)
    }
    emitState()
  }

  private fun emitState() {
    val wv = webView ?: return
    onStateChange(mapOf(
      "url" to (wv.url ?: ""),
      "title" to (wv.title ?: ""),
      "loading" to isPageLoading,
      "progress" to estimatedProgress,
      "canGoBack" to wv.canGoBack(),
      "canGoForward" to wv.canGoForward()
    ))
  }

  fun setDesktopMode(enabled: Boolean) {
    if (desktopMode == enabled) return
    desktopMode = enabled
    val wv = webView ?: return
    wv.settings.userAgentString = if (enabled) DESKTOP_UA else defaultUserAgent
    wv.url?.let { if (it.startsWith("http")) wv.reload() }
  }

  fun loadUrl(raw: String) {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return
    val normalized = if (trimmed.contains("://")) trimmed else "https://$trimmed"
    val parsed = Uri.parse(normalized)
    val scheme = parsed.scheme?.lowercase() ?: ""
    if (scheme != "http" && scheme != "https") return
    webView?.loadUrl(normalized)
  }

  fun goBack() { webView?.let { if (it.canGoBack()) it.goBack() } }
  fun goForward() { webView?.let { if (it.canGoForward()) it.goForward() } }
  fun reload() { webView?.reload() }
  fun stopLoading() { webView?.stopLoading() }

  // MARK: - Agent Action Execution

  fun executeAgentAction(cmdId: String, actionJson: String) {
    mainHandler.post {
      val action = try {
        JSONObject(actionJson)
      } catch (_: Throwable) {
        deliverResult(cmdId, JSONObject().put("ok", false).put("error", "Invalid action JSON."))
        return@post
      }
      runAction(action) { payload ->
        deliverResult(cmdId, payload)
      }
    }
  }

  private fun deliverResult(cmdId: String, payload: JSONObject) {
    onAgentResult(mapOf(
      "cmdId" to cmdId,
      "json" to payload.toString()
    ))
  }

  private fun currentTabsJson(): JSONArray {
    val wv = webView
    val tab = JSONObject()
      .put("index", 0)
      .put("id", "mobile-main")
      .put("url", wv?.url ?: "")
      .put("title", wv?.title ?: "")
      .put("active", true)
      .put("isLoading", isPageLoading)
    return JSONArray().put(tab)
  }

  private fun runAction(action: JSONObject, completion: (JSONObject) -> Unit) {
    val name = action.optString("name", "")
    when (name) {
      "navigate", "new_tab" -> agentNavigate(action, completion)
      "get_content", "extract" -> {
        val defaultFmt = if (name == "extract") "text" else "snapshot"
        val fmt = action.optString("format", defaultFmt).ifEmpty { defaultFmt }
        extractPageContent(fmt, completion)
      }
      "click" -> agentClick(action, completion)
      "type" -> agentType(action, completion)
      "select_option" -> agentSelectOption(action, completion)
      "press_key" -> agentPressKey(action, completion)
      "wait" -> {
        val secs = max(0.5, min(10.0, action.optDouble("seconds", 2.0)))
        mainHandler.postDelayed({ extractPageContent("snapshot", completion) }, (secs * 1000).toLong())
      }
      "scroll" -> agentScroll(action, completion)
      "screenshot" -> {
        val quality = action.optDouble("quality", 68.0)
        agentScreenshot(quality, completion)
      }
      "ping" -> agentPing(completion)
      "restart" -> {
        val prevUrl = webView?.url
        installWebView(preserveUrl = prevUrl)
        completion(JSONObject().put("ok", true).put("result", JSONObject()
          .put("url", prevUrl ?: "")
          .put("restarted", true)
          .put("tabs", currentTabsJson())
          .put("activeTabIndex", 0)
        ))
      }
      "list_tabs", "switch_tab", "close_tab" -> {
        completion(JSONObject().put("ok", true).put("result", JSONObject()
          .put("url", webView?.url ?: "")
          .put("title", webView?.title ?: "")
          .put("tabs", currentTabsJson())
          .put("activeTabIndex", 0)
        ))
      }
      "set_agent_status" -> {
        completion(JSONObject().put("ok", true).put("result", JSONObject().put("url", webView?.url ?: "")))
      }
      else -> {
        completion(JSONObject().put("ok", false).put("error", "Unsupported sidebar browser action: $name"))
      }
    }
  }

  private fun agentPing(completion: (JSONObject) -> Unit) {
    val wv = webView ?: run {
      completion(JSONObject().put("ok", false).put("error", "Browser view not ready."))
      return
    }
    var settled = false
    val timeout = Runnable {
      if (settled) return@Runnable
      settled = true
      completion(JSONObject().put("ok", true).put("result", JSONObject()
        .put("url", wv.url ?: "")
        .put("health", JSONObject()
          .put("jsAlive", false)
          .put("isLoading", isPageLoading)
          .put("estimatedProgress", estimatedProgress)
        )
      ))
    }
    mainHandler.postDelayed(timeout, 5000L)
    wv.evaluateJavascript("Date.now()") {
      if (settled) return@evaluateJavascript
      settled = true
      mainHandler.removeCallbacks(timeout)
      completion(JSONObject().put("ok", true).put("result", JSONObject()
        .put("url", wv.url ?: "")
        .put("health", JSONObject()
          .put("jsAlive", true)
          .put("isLoading", isPageLoading)
          .put("estimatedProgress", estimatedProgress)
        )
      ))
    }
  }

  private fun agentNavigate(action: JSONObject, completion: (JSONObject) -> Unit) {
    val raw = action.optString("url", "").trim()
    if (raw.isEmpty()) {
      completion(JSONObject().put("ok", false).put("error", "Missing URL for navigate."))
      return
    }
    val normalized = if (raw.contains("://")) raw else "https://$raw"
    val scheme = Uri.parse(normalized).scheme?.lowercase() ?: ""
    if (scheme != "http" && scheme != "https") {
      completion(JSONObject().put("ok", false).put("error", "Only http:// and https:// URLs are allowed."))
      return
    }
    finishPendingNav(null)
    waitForNextNavigation(18_000L) { err ->
      val current = webView?.url ?: ""
      if (err != null) {
        if (current.isNotEmpty() && current != "about:blank") {
          extractPageContent("snapshot", completion)
        } else {
          completion(JSONObject().put("ok", false).put("error", "Navigation failed: $err"))
        }
        return@waitForNextNavigation
      }
      mainHandler.postDelayed({ extractPageContent("snapshot", completion) }, 350L)
    }
    webView?.loadUrl(normalized)
  }

  private fun waitForNextNavigation(timeoutMs: Long, handler: (String?) -> Unit) {
    clearPendingNav()
    pendingNavCompletion = handler
    val r = Runnable { finishPendingNav("Page load timed out") }
    pendingNavTimeout = r
    mainHandler.postDelayed(r, timeoutMs)
  }

  private fun clearPendingNav() {
    pendingNavTimeout?.let { mainHandler.removeCallbacks(it) }
    pendingNavTimeout = null
    pendingNavCompletion = null
  }

  private fun finishPendingNav(error: String?) {
    pendingNavTimeout?.let { mainHandler.removeCallbacks(it) }
    pendingNavTimeout = null
    val cb = pendingNavCompletion
    pendingNavCompletion = null
    cb?.invoke(error)
  }

  private fun waitForPossibleNavigationAndExtract(completion: (JSONObject) -> Unit) {
    mainHandler.postDelayed({
      if (isPageLoading) {
        waitForNextNavigation(12_000L) {
          mainHandler.postDelayed({ extractPageContent("snapshot", completion) }, 350L)
        }
      } else {
        extractPageContent("snapshot", completion)
      }
    }, 350L)
  }

  private fun extractPageContent(format: String, completion: (JSONObject) -> Unit) {
    val wv = webView ?: run {
      completion(JSONObject().put("ok", false).put("error", "Browser view not ready."))
      return
    }
    val js = """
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
        const shortText = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
        if (fmt === 'html') {
          const raw = document.documentElement ? document.documentElement.outerHTML : '';
          return JSON.stringify({ url, title, content: raw.slice(0, 12000), truncated: raw.length > 12000 });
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
          const full = (title ? ('Title: ' + title + '\n\n') : '') + bodyText;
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
          let label = shortText(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || el.getAttribute('title') || el.getAttribute('name'), 80);
          if (!label && el.id) {
            const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
            if (lbl) label = shortText(lbl.innerText, 80);
          }
          const idHint = el.id ? (' #' + el.id) : '';
          const hrefHint = (tag === 'a' && el.href) ? (' -> ' + el.href.slice(0, 120)) : '';
          const isPwd = tag === 'input' && (el.type || '').toLowerCase() === 'password';
          const valHint = (!isPwd && (tag === 'input' || tag === 'textarea' || tag === 'select') && el.value)
            ? (' value="' + shortText(el.value, 40) + '"') : '';
          elems.push('[' + ref + '] ' + role + (label ? (' "' + label + '"') : '') + idHint + valHint + hrefHint);
        }
        const sections = [];
        if (title) sections.push('Title: ' + title);
        if (elems.length) sections.push('Interactive elements:\n' + elems.join('\n'));
        if (bodyText) sections.push('Page text:\n' + bodyText);
        const combined = sections.join('\n\n');
        return JSON.stringify({ url, title, content: combined.slice(0, 10000), truncated: combined.length > 10000, links });
      })(${JSONObject.quote(format)});
    """.trimIndent()

    wv.evaluateJavascript(js) { raw ->
      val decoded = decodeJsString(raw)
      val parsed = try { if (decoded != null) JSONObject(decoded) else null } catch (_: Throwable) { null }
      if (parsed != null) {
        parsed.put("tabs", currentTabsJson()).put("activeTabIndex", 0)
        completion(JSONObject().put("ok", true).put("result", parsed))
      } else {
        completion(JSONObject().put("ok", true).put("result", JSONObject()
          .put("url", wv.url ?: "")
          .put("content", "")
          .put("tabs", currentTabsJson())
          .put("activeTabIndex", 0)
        ))
      }
    }
  }

  private fun agentClick(action: JSONObject, completion: (JSONObject) -> Unit) {
    val wv = webView ?: return completion(JSONObject().put("ok", false).put("error", "Browser view not ready."))
    val ref = action.optString("ref", "")
    val selector = action.optString("selector", "")
    val elementHint = action.optString("element", "")
    if (ref.isEmpty() && selector.isEmpty() && elementHint.isEmpty()) {
      completion(JSONObject().put("ok", false).put("error", "click requires a ref or selector."))
      return
    }
    val js = """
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
          el = candidates.find((c) => isVisible(c) && ((c.innerText || c.getAttribute('aria-label') || c.value || c.title || '').replace(/\s+/g, ' ').trim().toLowerCase() === needle))
            || candidates.find((c) => isVisible(c) && ((c.innerText || c.getAttribute('aria-label') || c.value || c.title || '').replace(/\s+/g, ' ').trim().toLowerCase().includes(needle)))
            || null;
        }
        if (!el) return JSON.stringify({ ok: false, error: 'Element not found for ' + (ref || sel || hint) });
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
        if (typeof el.focus === 'function') el.focus();
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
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
        return JSON.stringify({ ok: true, url: location.href });
      })(${JSONObject.quote(ref)}, ${JSONObject.quote(selector)}, ${JSONObject.quote(elementHint)});
    """.trimIndent()
    wv.evaluateJavascript(js) { raw ->
      val parsed = parseJsJson(raw)
      if (parsed != null && !parsed.optBoolean("ok", true)) {
        completion(JSONObject().put("ok", false).put("error", parsed.optString("error", "Element not found.")))
        return@evaluateJavascript
      }
      waitForPossibleNavigationAndExtract(completion)
    }
  }

  private fun agentType(action: JSONObject, completion: (JSONObject) -> Unit) {
    val wv = webView ?: return completion(JSONObject().put("ok", false).put("error", "Browser view not ready."))
    val ref = action.optString("ref", "")
    val selector = action.optString("selector", "")
    val elementHint = action.optString("element", "")
    val text = action.optString("text", "")
    val clear = action.optBoolean("clear", true)
    val submit = action.optBoolean("submit", false)

    val js = """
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
          const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
          el.dispatchEvent(new KeyboardEvent('keydown', opts));
          el.dispatchEvent(new KeyboardEvent('keypress', opts));
          el.dispatchEvent(new KeyboardEvent('keyup', opts));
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
      })(${JSONObject.quote(ref)}, ${JSONObject.quote(selector)}, ${JSONObject.quote(elementHint)}, ${JSONObject.quote(text)}, $clear, $submit);
    """.trimIndent()
    wv.evaluateJavascript(js) { raw ->
      val parsed = parseJsJson(raw)
      if (parsed != null && !parsed.optBoolean("ok", true)) {
        completion(JSONObject().put("ok", false).put("error", parsed.optString("error", "Input not found.")))
        return@evaluateJavascript
      }
      if (submit) waitForPossibleNavigationAndExtract(completion)
      else mainHandler.postDelayed({ extractPageContent("snapshot", completion) }, 200L)
    }
  }

  private fun agentSelectOption(action: JSONObject, completion: (JSONObject) -> Unit) {
    val wv = webView ?: return completion(JSONObject().put("ok", false).put("error", "Browser view not ready."))
    val ref = action.optString("ref", "")
    val selector = action.optString("selector", "")
    val value = action.optString("value", "")
    val label = action.optString("label", "")
    val index = action.optInt("index", -1)
    val js = """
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
      })(${JSONObject.quote(ref)}, ${JSONObject.quote(selector)}, ${JSONObject.quote(value)}, ${JSONObject.quote(label)}, $index);
    """.trimIndent()
    wv.evaluateJavascript(js) { raw ->
      val parsed = parseJsJson(raw)
      if (parsed != null && !parsed.optBoolean("ok", true)) {
        completion(JSONObject().put("ok", false).put("error", parsed.optString("error", "Option not found.")))
        return@evaluateJavascript
      }
      mainHandler.postDelayed({ extractPageContent("snapshot", completion) }, 250L)
    }
  }

  private fun agentPressKey(action: JSONObject, completion: (JSONObject) -> Unit) {
    val wv = webView ?: return completion(JSONObject().put("ok", false).put("error", "Browser view not ready."))
    val key = action.optString("key", "")
    val ref = action.optString("ref", "")
    val selector = action.optString("selector", "")
    if (key.isEmpty()) {
      completion(JSONObject().put("ok", false).put("error", "press_key requires a key."))
      return
    }
    val js = """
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
      })(${JSONObject.quote(key)}, ${JSONObject.quote(ref)}, ${JSONObject.quote(selector)});
    """.trimIndent()
    wv.evaluateJavascript(js) {
      waitForPossibleNavigationAndExtract(completion)
    }
  }

  private fun agentScroll(action: JSONObject, completion: (JSONObject) -> Unit) {
    val wv = webView ?: return completion(JSONObject().put("ok", false).put("error", "Browser view not ready."))
    val direction = action.optString("direction", "down")
    val amount = action.optInt("amount", 0)
    val js = """
      (function(dir, amt) {
        const step = amt > 0 ? amt : Math.max(300, Math.round(window.innerHeight * 0.78));
        if (dir === 'top') window.scrollTo(0, 0);
        else if (dir === 'bottom') window.scrollTo(0, document.body.scrollHeight || 999999);
        else if (dir === 'up') window.scrollBy(0, -step);
        else window.scrollBy(0, step);
        return JSON.stringify({ scrollY: Math.round(window.scrollY) });
      })(${JSONObject.quote(direction)}, $amount);
    """.trimIndent()
    wv.evaluateJavascript(js) {
      mainHandler.postDelayed({ extractPageContent("snapshot", completion) }, 250L)
    }
  }

  private fun agentScreenshot(quality: Double, completion: (JSONObject) -> Unit) {
    val wv = webView ?: return completion(JSONObject().put("ok", false).put("error", "Browser view not ready."))
    val w = wv.width
    val h = wv.height
    if (w <= 0 || h <= 0) {
      completion(JSONObject().put("ok", false).put("error", "Browser view has zero size."))
      return
    }
    try {
      val scale = if (w > 900) 900f / w.toFloat() else 1f
      val outW = max(1, (w * scale).roundToInt())
      val outH = max(1, (h * scale).roundToInt())
      val bmp = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
      val canvas = Canvas(bmp)
      canvas.scale(scale, scale)
      wv.draw(canvas)
      val baos = ByteArrayOutputStream()
      val q = max(30, min(95, quality.roundToInt()))
      bmp.compress(Bitmap.CompressFormat.JPEG, q, baos)
      bmp.recycle()
      val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
      completion(JSONObject().put("ok", true).put("result", JSONObject()
        .put("url", wv.url ?: "")
        .put("screenshotBase64", b64)
        .put("screenshotMime", "image/jpeg")
        .put("tabs", currentTabsJson())
        .put("activeTabIndex", 0)
      ))
    } catch (e: Throwable) {
      completion(JSONObject().put("ok", false).put("error", "Snapshot failed: ${e.message}"))
    }
  }

  private fun decodeJsString(raw: String?): String? {
    if (raw.isNullOrBlank() || raw == "null") return null
    return try {
      val v = JSONTokener(raw).nextValue()
      v as? String
    } catch (_: Throwable) {
      null
    }
  }

  private fun parseJsJson(raw: String?): JSONObject? {
    val str = decodeJsString(raw) ?: return null
    return try { JSONObject(str) } catch (_: Throwable) { null }
  }

  companion object {
    @Volatile
    private var activeInstanceRef: WeakReference<DigbyBrowserWebView>? = null

    val activeInstance: DigbyBrowserWebView?
      get() = activeInstanceRef?.get()

    private const val DESKTOP_UA =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
  }
}
