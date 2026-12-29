/**
 * Source-level regression pins for the macOS self-host client's native
 * multi-tab WKWebView Split-Sidebar Browser (`SidebarBrowser.swift`),
 * `main.swift` bridge wiring, and `--profile browser` installer toggle.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const SIDEBAR_SWIFT = readFileSync(
  fileURLToPath(new URL('../../apps/macos/Sources/Digby/SidebarBrowser.swift', import.meta.url)),
  'utf8',
);
const MAIN_SWIFT = readFileSync(
  fileURLToPath(new URL('../../apps/macos/Sources/Digby/main.swift', import.meta.url)),
  'utf8',
);
const BUILD_SH = readFileSync(
  fileURLToPath(new URL('../../apps/macos/build-app.sh', import.meta.url)),
  'utf8',
);
const SELFHOST_MANAGER = readFileSync(
  fileURLToPath(new URL('../../apps/macos/Sources/Digby/SelfHostManager.swift', import.meta.url)),
  'utf8',
);
const SELFHOST_WINDOW = readFileSync(
  fileURLToPath(new URL('../../apps/macos/Sources/Digby/SelfHostSetupWindow.swift', import.meta.url)),
  'utf8',
);

describe('macOS self-host native split-sidebar browser pins', () => {
  it('build-app.sh compiles SidebarBrowser.swift into the universal Digby.app binary', () => {
    expect(BUILD_SH).toContain('"$HERE/Sources/Digby/SidebarBrowser.swift"');
  });

  it('SidebarBrowser.swift enforces http/https-only navigation and dynamic Light/Dark AppKit chrome', () => {
    expect(SIDEBAR_SWIFT).toContain('final class SidebarBrowserController');
    expect(SIDEBAR_SWIFT).toContain('func executeAgentAction(');
    expect(SIDEBAR_SWIFT).toContain('data-digby-ref');
    expect(SIDEBAR_SWIFT).toContain('takeSnapshot');
    expect(SIDEBAR_SWIFT).toContain('DynamicChromeView');
    expect(SIDEBAR_SWIFT).toContain('effectiveAppearance.performAsCurrentDrawingAppearance');
    expect(SIDEBAR_SWIFT).toContain('viewDidChangeEffectiveAppearance');
    expect(SIDEBAR_SWIFT).toContain('viewDidMoveToWindow');
    expect(SIDEBAR_SWIFT).toMatch(/scheme\s*==\s*"http"\s*\|\|\s*scheme\s*==\s*"https"/);
  });

  it('main.swift advertises sidebar capabilities alongside canManageSelfHost and bridges browser/browserAgent/teachDemo', () => {
    expect(MAIN_SWIFT).toContain('canManageSelfHost: true');
    expect(MAIN_SWIFT).toContain('canSidebarBrowser: true');
    expect(MAIN_SWIFT).toContain('canSidebarTabs: true');
    expect(MAIN_SWIFT).toContain('canSidebarAgent: true');
    expect(MAIN_SWIFT).toContain('canTeachDemo: true');
    expect(MAIN_SWIFT).toContain('NSSplitViewDelegate');
    expect(MAIN_SWIFT).toContain('case "browser":');
    expect(MAIN_SWIFT).toContain('case "browserAgent":');
    expect(MAIN_SWIFT).toContain('case "startTeachDemo":');
    expect(MAIN_SWIFT).toContain('case "stopTeachDemo":');
    expect(MAIN_SWIFT).toContain('digby:sidebar-browser-state');
    expect(MAIN_SWIFT).toContain('digby:sidebar-agent-result');
    expect(MAIN_SWIFT).toContain('digby:sidebar-agent-control');
    expect(MAIN_SWIFT).toContain('digby:demo-steps');
    expect(MAIN_SWIFT).toContain('private func isOAuthURL(_ url: URL) -> Bool');
  });

  it('SelfHostManager and SelfHostSetupWindow support optional local container browser (--profile browser)', () => {
    expect(SELFHOST_MANAGER).toContain('var enableLocalBrowser: Bool');
    expect(SELFHOST_MANAGER).toContain('let browserEnabled: Bool');
    expect(SELFHOST_MANAGER).toContain('BROWSER_SERVICE_SECRET');
    expect(SELFHOST_MANAGER).toContain('BROWSER_SERVICE_ENABLED');
    expect(SELFHOST_MANAGER).toContain('["--profile", "browser"]');
    expect(SELFHOST_WINDOW).toContain('id="chkBrowser"');
    expect(SELFHOST_WINDOW).toContain('enableLocalBrowser');
  });

  it('hardens main-shell bridge origin/frame checks, link routing, and sidebar scheme hand-off', () => {
    // Major 1: decidePolicyFor step 3 routes strictly on host (no !isOAuthURL bypass)
    // and isOAuthURL never matches arbitrary third-party /oauth or /authorize paths.
    const decideStart = MAIN_SWIFT.indexOf('decidePolicyFor navigationAction');
    const decideEnd = MAIN_SWIFT.indexOf('decidePolicyFor navigationResponse');
    expect(decideStart).toBeGreaterThan(-1);
    expect(decideEnd).toBeGreaterThan(decideStart);
    const decideBody = MAIN_SWIFT.slice(decideStart, decideEnd);
    expect(decideBody).not.toContain('isOAuthURL');
    const oauthStart = MAIN_SWIFT.indexOf('private func isOAuthURL');
    const oauthEnd = MAIN_SWIFT.indexOf('private func appVersion');
    expect(oauthStart).toBeGreaterThan(-1);
    expect(oauthEnd).toBeGreaterThan(oauthStart);
    const oauthBody = MAIN_SWIFT.slice(oauthStart, oauthEnd);
    expect(oauthBody).not.toContain('path.contains("/oauth")');
    expect(oauthBody).not.toContain('path.contains("/authorize")');
    expect(MAIN_SWIFT).toContain('private func hostMatches(_ host: String, domain: String) -> Bool');
    expect(MAIN_SWIFT).toContain('h == domain || h.hasSuffix("." + domain)');
    expect(MAIN_SWIFT).not.toContain('host.contains("github.com")');
    expect(MAIN_SWIFT).not.toContain('host.contains("google.com")');
    expect(MAIN_SWIFT).toContain('message.webView === webView');
    expect(MAIN_SWIFT).toContain('message.frameInfo.isMainFrame');
    expect(MAIN_SWIFT).toContain('DigbyServerConfig.shared.isAppHost(message.frameInfo.securityOrigin.host)');

    // Major 2: SidebarBrowser only hands off mailto/tel/sms on main-frame link activation, refusing file:
    expect(SIDEBAR_SWIFT).toContain('let allowedExternalSchemes: Set<String> = ["mailto", "tel", "sms"]');
    expect(SIDEBAR_SWIFT).toContain('scheme != "file"');
    expect(SIDEBAR_SWIFT).toContain('navigationAction.navigationType == .linkActivated');
    expect(SIDEBAR_SWIFT).toContain('navigationAction.targetFrame?.isMainFrame == true');
    expect(SIDEBAR_SWIFT).toContain('message.frameInfo.securityOrigin.host');
    expect(SIDEBAR_SWIFT).toContain('if cookie.isSecure && !isHttps { return false }');
    expect(SIDEBAR_SWIFT).toContain('willPerformHTTPRedirection');
    expect(SIDEBAR_SWIFT).toContain('static func cookieHeader(for targetURL: URL, cookies: [HTTPCookie])');
    expect(SIDEBAR_SWIFT).toContain('(rawName as NSString).lastPathComponent');

    // Minors 3-5: bounded streaming downloads, per-download destination map, superseding nav resolution
    expect(SIDEBAR_SWIFT).toContain('final class BoundedAgentDownloadDelegate');
    expect(SIDEBAR_SWIFT).toContain('expectedContentLength');
    expect(SIDEBAR_SWIFT).toContain('pendingDownloadDests[ObjectIdentifier(download)]');
    expect(SIDEBAR_SWIFT).toContain('Navigation superseded by a newer request');
  });
});
