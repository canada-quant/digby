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
});
