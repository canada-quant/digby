/**
 * Expo app config (M2-prep privacy manifest wiring; SUP-8 store readiness).
 *
 * Function form: Expo passes app.json's `expo` object in as `config`; this
 * adds what JSON cannot express:
 *
 *   - `ios.privacyManifests` from the committed `PrivacyInfo.xcprivacy` (the
 *     SINGLE SOURCE OF TRUTH — edit the plist, not this file).
 *     `withDefaultPlugins` → `withPrivacyInfo` (@expo/prebuild-config) writes
 *     the merged manifest into the native ios/ project at prebuild/EAS-build
 *     time. Without this, prebuild would NOT ship our manifest (the default
 *     template only covers its own required-reason APIs).
 *   - `ios.appleTeamId` from APPLE_TEAM_ID (owner-console gate 3 — Apple
 *     Developer enrollment): needed to sign the widget extension and the App
 *     Group. It only exists once the owner enrols, so it comes from the
 *     environment (EAS env / local shell), never invented here.
 *
 * Everything else — version, build numbers, App Group entitlement, plugins
 * (widgets, App Intents, launcher shortcuts, notifications, device auth,
 * background refresh) — lives in app.json.
 */

const fs = require('fs');
const path = require('path');
const plistModule = require('@expo/plist');
const plist = plistModule.default ?? plistModule; // CJS/ESM interop

// JSON round-trip: @expo/plist's parse returns NULL-PROTOTYPE objects, and
// SDK 57's @expo/config serializer calls val.hasOwnProperty(prop) — which
// throws on a null prototype, breaking every `expo config` / `eas build`.
// Round-tripping restores plain prototypes; the manifest is JSON-safe.
const privacyManifests = JSON.parse(
  JSON.stringify(plist.parse(fs.readFileSync(path.join(__dirname, 'PrivacyInfo.xcprivacy'), 'utf8')))
);

module.exports = ({ config }) => {
  const appleTeamId = process.env.APPLE_TEAM_ID || config.ios?.appleTeamId;
  return {
    ...config,
    ios: {
      ...config.ios,
      ...(appleTeamId ? { appleTeamId } : {}),
      privacyManifests,
    },
  };
};
