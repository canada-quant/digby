/**
 * Source-level regression pins for the macOS self-host installer's first-admin
 * creation, zero-admin recovery flow, and headless CI Developer ID notarization.
 *
 * Mirrors the `mic-entitlement.61823826.test.ts` / `desktop-file-picker-pins.test.ts`
 * idiom so Linux CI verifies every macOS installer & notarization security invariant
 * alongside the `macos-15` universal Swift compilation check.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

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
const MAIN_SWIFT = readFileSync(
  fileURLToPath(new URL('../../apps/macos/Sources/Digby/main.swift', import.meta.url)),
  'utf8',
);
const SERVER_CONFIG_SWIFT = readFileSync(
  fileURLToPath(new URL('../../apps/macos/Sources/Digby/DigbyServerConfig.swift', import.meta.url)),
  'utf8',
);

describe('macOS self-host installer — headless notarization & first-admin bootstrap pins', () => {
  it('build-app.sh supports headless notarization without passing --password on process argv', () => {
    expect(BUILD_SH).toContain('notary_submit()');
    expect(BUILD_SH).toContain('ensure_notary_profile()');
    // Never leak app-specific passwords into `ps` argv
    expect(BUILD_SH).not.toContain('--password');
    // Ephemeral .p8 key uses mktemp with an explicit EXIT trap removal
    expect(BUILD_SH).toMatch(/key_file="\$\(mktemp\)"/);
    expect(BUILD_SH).toContain('trap \'rm -f "$key_file"\' EXIT');
    // Ephemeral keychain profile is cleaned up in the top-level EXIT trap
    expect(BUILD_SH).toContain('cleanup_build()');
    expect(BUILD_SH).toContain('security delete-generic-password');
    // PTY disables ECHO and redacts password before stderr on failure
    expect(BUILD_SH).toContain('~termios.ECHO');
    expect(BUILD_SH).toContain('b"<redacted>"');
  });

  it('build-app.sh tolerates spctl exit 3 on Gatekeeper-disabled dev hosts while failing on real errors', () => {
    expect(BUILD_SH).toContain('spctl -a -vvv -t exec "$APP" || {');
    expect(BUILD_SH).toMatch(/if \[ "\$rc" -eq 3 \]; then/);
    expect(BUILD_SH).toContain('xcrun stapler validate "$APP"');
    expect(BUILD_SH).toContain('xcrun stapler validate "$OUT_DMG"');
  });

  it('SelfHostManager probes local admin state, creates first admin, and serializes zero-admin SQL promotion', () => {
    expect(SELFHOST_MANAGER).toContain('func probeLocalAdminStateSync(');
    expect(SELFHOST_MANAGER).toContain('func createLocalAdmin(');
    expect(SELFHOST_MANAGER).toContain('func promoteExistingUserToAdmin(');
    // Only replace placeholder POSTGRES_PASSWORD when the Postgres data volume does not already exist
    expect(SELFHOST_MANAGER).toContain('"volume", "inspect", "digby-selfhost_digby_postgres_data"');
    expect(SELFHOST_MANAGER).toContain('!pgVolumeExists && existingPgPass == "digby-local-password-change-me"');
    // Never silently enable SELFHOST_ADMIN_FIRST_SIGNUP on existing installs
    expect(SELFHOST_MANAGER).not.toContain('Self-heal partial/prior local installs');
    // Advisory lock runs as its own separate statement BEFORE the guarded UPDATE under READ COMMITTED
    expect(SELFHOST_MANAGER).toMatch(/BEGIN;\s*SELECT pg_advisory_xact_lock\(742019331::bigint\);\s*WITH guard AS \(/);
    expect(SELFHOST_MANAGER).toContain('WHERE NOT EXISTS (');
    expect(SELFHOST_MANAGER).toContain("lower(:'target_email')");
    expect(SELFHOST_MANAGER).toContain('"-v", "target_email=\\(clean)"');
    // Multiple Set-Cookie headers preserved via ephemeral HTTPCookieStorage
    expect(SELFHOST_MANAGER).toContain('cfg.httpCookieStorage?.cookies(for: url)');
  });

  it('SelfHostSetupWindow exposes fresh-install admin creation, zero-admin recovery, and non-guest routing', () => {
    expect(SELFHOST_WINDOW).toContain('id="adminRecoveryCard"');
    expect(SELFHOST_WINDOW).toContain('id="adminPassword"');
    expect(SELFHOST_WINDOW).toContain('case "createLocalAdmin":');
    expect(SELFHOST_WINDOW).toContain('case "promoteExistingAdmin":');
    expect(SELFHOST_WINDOW).toContain('/login?signup=true&redirect=/setup');
    // Do not claim the user is already signed in when promoteExistingAdmin returns session: nil
    expect(SELFHOST_WINDOW).toContain('sign in if prompted');
  });

  it('main.swift hands off bootstrap cookies and overwrites stale origin-scoped accessToken in WKWebView', () => {
    expect(MAIN_SWIFT).toContain('private func openServerTarget(_ target: SelfHostManager.LaunchTarget)');
    expect(MAIN_SWIFT).toContain('store.setCookie(cookie)');
    expect(MAIN_SWIFT).toContain('private func injectPendingBootstrapTokenIfNeeded(for url: URL?)');
    expect(MAIN_SWIFT).toContain('currentOrigin.lowercased() == pending.origin.lowercased()');
    // Must overwrite stale non-admin localStorage tokens instead of skipping when any token exists
    expect(MAIN_SWIFT).not.toContain("if (!localStorage.getItem('accessToken'))");
    expect(MAIN_SWIFT).toContain("const prev = localStorage.getItem('accessToken');");
    expect(MAIN_SWIFT).toContain('self?.webView.reload()');
  });

  it('auto-opens Admin Recovery on upgraded local installs with 0 admins and exposes Settings Reset', () => {
    expect(MAIN_SWIFT).toContain('private func probeLocalServerOnLaunch()');
    expect(MAIN_SWIFT).toContain('if status.stackHealthy && status.adminKnown && !status.hasAdmin');
    expect(MAIN_SWIFT).toContain('openSelfHostSetup(focusUpdate: false, focusAdminRecovery: true)');
    expect(MAIN_SWIFT).toContain('Reset App Settings & Run Setup Wizard…');
    expect(MAIN_SWIFT).toContain('DigbyServerConfig.shared.resetSavedSettings()');
    expect(MAIN_SWIFT).toContain('dataStore.removeData(ofTypes: types, modifiedSince: .distantPast)');
    expect(SERVER_CONFIG_SWIFT).toContain('func resetSavedSettings()');
    // Updating an existing 0-admin stack must keep the setup window open on the recovery card
    expect(SELFHOST_MANAGER).toContain('let needsAdminRecovery: Bool');
    expect(SELFHOST_MANAGER).toContain('needsAdminRecovery: stayForAdminRecovery');
    expect(SELFHOST_WINDOW).toContain('if launchTarget.needsAdminRecovery');
    expect(SELFHOST_WINDOW).toContain("msg.type === 'needsAdmin'");
    expect(SELFHOST_WINDOW).toContain('highlightAdminRecovery()');
  });

  it('hydrates and instantly toggles nightly auto-update and 1-click update LaunchAgents on existing Mac installs', () => {
    expect(SELFHOST_MANAGER).toContain('func setAutoUpdateEnabled(');
    expect(SELFHOST_MANAGER).toContain('func setDeployButtonEnabled(');
    expect(SELFHOST_MANAGER).toContain('private func setAutomationFlag(');
    expect(SELFHOST_MANAGER).toContain('"--enable-auto"');
    expect(SELFHOST_MANAGER).toContain('"--disable-auto"');
    expect(SELFHOST_WINDOW).toContain('id="chkAutoUpdate"');
    expect(SELFHOST_WINDOW).toContain('case "toggleAutoUpdate":');
    expect(SELFHOST_WINDOW).toContain('case "toggleDeployButton":');
    expect(SELFHOST_WINDOW).toContain("$('chkAutoUpdate').checked = !!s.autoUpdateEnabled;");
    expect(SELFHOST_WINDOW).toContain("$('chkDeployBtn').checked = !!s.deployButtonEnabled;");
    expect(SELFHOST_WINDOW).toContain("$('chkAutoUpdate').onchange =");
    expect(SELFHOST_WINDOW).toContain("action: 'toggleAutoUpdate'");
  });
});
