#!/usr/bin/env node
/**
 * Export the production iOS Metro JS bundle (--no-bytecode so we can inspect
 * the actual emitted JS module graph) and verify zero known RN 0.88 iOS launch
 * crash hazards exist in the compiled bundle:
 *
 *  1. `expo export --platform ios --no-bytecode` must exit 0.
 *  2. No `asyncRequire` call targeting `react-native` (which calls
 *     `metroImportAll` -> `get PushNotificationIOS` -> `new NativeEventEmitter(null)`).
 *  3. `isAppleSignInAvailable` must NOT call `asyncRequire`.
 *
 * Used by `.github/workflows/mobile.yml` and local pre-OTA verification.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-ios-bundle-verify-'));

try {
  execFileSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['expo', 'export', '--platform', 'ios', '--no-bytecode', '--output-dir', outDir],
    {
      cwd: MOBILE_ROOT,
      stdio: 'inherit',
      env: { ...process.env, CI: '1' },
    },
  );

  const jsDir = path.join(outDir, '_expo', 'static', 'js', 'ios');
  const bundles = fs.existsSync(jsDir)
    ? fs.readdirSync(jsDir).filter((f) => f.endsWith('.js'))
    : [];

  if (bundles.length === 0) {
    throw new Error(`No exported iOS JS bundle found under ${jsDir}`);
  }

  for (const file of bundles) {
    const src = fs.readFileSync(path.join(jsDir, file), 'utf8');
    const sizeKb = Math.round(Buffer.byteLength(src, 'utf8') / 1024);

    // Confirm our fixed Sign in with Apple check does not call asyncRequire.
    const appleFnMatch = src.match(/function\s+isAppleSignInAvailable\b[\s\S]{0,600}/);
    if (appleFnMatch && /asyncRequire/.test(appleFnMatch[0])) {
      throw new Error(`${file}: isAppleSignInAvailable still invokes asyncRequire()`);
    }

    // Confirm PushNotificationIOS module body is NOT pulled into the iOS bundle
    // via dynamic/namespace react-native imports. (Note: react-native/index.js
    // keeps its lazy getter string, so check for the actual module implementation
    // string from PushNotificationIOS.js — `NativePushNotificationManagerIOS`.)
    if (src.includes('NativePushNotificationManagerIOS')) {
      // Only fail if something calls metroImportAll / asyncRequire on react-native's module ID.
      const rnIndexMatch = src.match(/__d\(function\([^)]*\)\{[\s\S]{0,4000}PushNotificationIOS[\s\S]{0,500}\},(\d+),\[/);
      if (rnIndexMatch) {
        const rnModuleId = rnIndexMatch[1];
        const asyncRnRe = new RegExp(`asyncRequire\\(\\s*${rnModuleId}\\b`);
        const importAllRnRe = new RegExp(`metroImportAll\\(\\s*${rnModuleId}\\b`);
        if (asyncRnRe.test(src) || importAllRnRe.test(src)) {
          throw new Error(
            `${file}: bundle calls asyncRequire/metroImportAll on react-native module ${rnModuleId} (triggers PushNotificationIOS NativeEventEmitter crash on iOS 0.88)`,
          );
        }
      }
    }

    console.log(`[verify-ios-bundle] OK: ${file} (${sizeKb} KB) — zero asyncRequire/metroImportAll on react-native`);
  }
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
