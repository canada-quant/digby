/**
 * iOS home-screen widget target (SUP-8) — generated into the Xcode project by
 * @bacons/apple-targets at `expo prebuild` (never edit ios/ by hand).
 *
 *   - AgentWidget.swift   the WidgetKit widget: one agent per widget, picked in
 *                         the widget's "Edit Widget" sheet (SelectAgentIntent).
 *   - _shared/            linked into BOTH this extension and the main app:
 *                         the snapshot model, the App Group store and the
 *                         AgentEntity the widget AND the App Intents use.
 *
 * The App Group must match app.config.js ios.entitlements (the plugin mirrors
 * it when unset; it is spelled out here so a typo cannot silently split them).
 * The widget reads ONLY the counts-only snapshot the app writes there — no
 * token, no message content (lib/widget-snapshot.ts).
 *
 * @type {import('@bacons/apple-targets/app.plugin').ConfigFunction}
 */
module.exports = (config) => ({
  type: 'widget',
  name: 'DigbyWidget',
  displayName: 'Digby',
  bundleIdentifier: '.widget',
  deploymentTarget: '17.0',
  frameworks: ['SwiftUI', 'WidgetKit', 'AppIntents', 'ActivityKit'],
  colors: {
    $accent: { light: '#1F1F1F', dark: '#F5F5F5' },
    $widgetBackground: { light: '#FFFFFF', dark: '#141414' },
    digbyMuted: { light: '#52525B', dark: '#A1A1AA' },
    digbyWarning: { light: '#B45309', dark: '#FBBF24' },
  },
  entitlements: {
    'com.apple.security.application-groups': config.ios?.entitlements?.['com.apple.security.application-groups'] ?? ['group.ai.digby.mobile'],
  },
});
