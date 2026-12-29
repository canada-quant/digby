/**
 * Metro / React Native 0.88 bundle-safety pins.
 *
 * Regression pin for Digby iOS 1.0.4 (13)/(14) launch crash
 * (`Invariant Violation: new NativeEventEmitter() requires a non-null argument`
 * at `get PushNotificationIOS` <- `metroImportAll` <- `asyncRequire` <- `isAppleSignInAvailable`):
 *
 * Metro compiles `await import('react-native')` (and namespace `import * as RN from 'react-native'`)
 * via `metroImportAll`, which eagerly evaluates EVERY lazy getter on `react-native/index.js` —
 * including deprecated `PushNotificationIOS`, whose module body runs
 * `new NativeEventEmitter(NativePushNotificationManagerIOS)` where the native module is `null`
 * in RN 0.88 New Architecture, throwing a synchronous `RCTFatal` inside `guardedLoadModule`
 * (uncatchable by caller `try/catch`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const MOBILE_ROOT = path.resolve(__dirname, '..');

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.expo' || entry.name === 'dist' || entry.name === 'ios' || entry.name === 'android') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name) && !/\.test\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('Metro / React Native barrel import safety', () => {
  const files = walkSourceFiles(MOBILE_ROOT);

  it('forbids dynamic import("react-native") anywhere in apps/mobile source', () => {
    const offenders: string[] = [];
    const dynamicRnRe = /\bimport\s*\(\s*['"]react-native['"]\s*\)/;
    for (const file of files) {
      const src = stripComments(fs.readFileSync(file, 'utf8'));
      if (dynamicRnRe.test(src)) {
        offenders.push(path.relative(MOBILE_ROOT, file));
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `Dynamic import('react-native') triggers metroImportAll -> PushNotificationIOS -> RCTFatal on iOS 0.88: ${offenders.join(', ')}`,
    );
  });

  it('forbids namespace `import * as ... from "react-native"` anywhere in apps/mobile source', () => {
    const offenders: string[] = [];
    const namespaceRnRe = /\bimport\s+\*\s+as\s+\w+\s+from\s+['"]react-native['"]/;
    for (const file of files) {
      const src = stripComments(fs.readFileSync(file, 'utf8'));
      if (namespaceRnRe.test(src)) {
        offenders.push(path.relative(MOBILE_ROOT, file));
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `Namespace import from 'react-native' can enumerate deprecated RN getters on iOS: ${offenders.join(', ')}`,
    );
  });

  it('keeps apple-auth-native.ts on static named imports with zero dynamic imports', () => {
    const nativeSrc = stripComments(fs.readFileSync(path.join(MOBILE_ROOT, 'lib/apple-auth-native.ts'), 'utf8'));
    assert.match(nativeSrc, /import\s+\{\s*Platform\s*\}\s+from\s+['"]react-native['"]/);
    assert.doesNotMatch(nativeSrc, /\bimport\s*\(/);
  });
});
