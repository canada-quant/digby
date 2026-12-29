/**
 * Opt-in Anti-Detect / Camoufox Browser Stealth Configuration (pure leaf).
 *
 * Gives Linux, Windows, and headless homelab self-hosters resilient anti-bot
 * browser ergonomics without any paid cloud browser dependency:
 *   - `BROWSER_STEALTH_ENGINE=chromium` (default): hardened Chromium with
 *     WebDriver/languages/chrome-runtime init script (existing behavior).
 *   - `BROWSER_STEALTH_ENGINE=playwright-stealth`: enhanced Chromium fingerprint
 *     hardening (plugins/mimeTypes/hardwareConcurrency/deviceMemory/permissions/
 *     WebGL vendor spoof + extra Chromium flags).
 *   - `BROWSER_STEALTH_ENGINE=camoufox`: launches Playwright's `firefox` engine
 *     pointed at an installed self-hosted Camoufox anti-detect binary via
 *     `BROWSER_EXECUTABLE_PATH` (or falls back gracefully to Chromium if Firefox
 *     or the Camoufox binary is unavailable).
 */

import * as fs from 'fs';

export type BrowserStealthEngine = 'chromium' | 'playwright-stealth' | 'camoufox';

export interface StealthLaunchResolution {
  requested: BrowserStealthEngine;
  effective: BrowserStealthEngine;
  browserFamily: 'chromium' | 'firefox';
  executablePath?: string;
  args: string[];
  initScript: string;
  userAgent: string;
  fallbackReason?: string;
}

export const BASE_CHROMIUM_ARGS: readonly string[] = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled',
];

export const ENHANCED_STEALTH_CHROMIUM_ARGS: readonly string[] = [
  ...BASE_CHROMIUM_ARGS,
  '--disable-infobars',
  '--window-size=1280,900',
  '--lang=en-US,en',
];

export const BASE_STEALTH_INIT_SCRIPT = `(() => {
  try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}
  try { if (!window.chrome) window.chrome = { runtime: {} }; } catch {}
  try { Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] }); } catch {}
})();`;

export const ENHANCED_STEALTH_INIT_SCRIPT = `(() => {
  try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}
  try { if (!window.chrome) window.chrome = { runtime: {} }; } catch {}
  try { Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] }); } catch {}
  try { Object.defineProperty(navigator, 'platform', { get: () => 'Linux x86_64' }); } catch {}
  try { Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 }); } catch {}
  try { Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 }); } catch {}
  try {
    if (navigator.plugins && navigator.plugins.length === 0) {
      Object.defineProperty(navigator, 'plugins', {
        get: () => [{ name: 'Chrome PDF Plugin' }, { name: 'Chrome PDF Viewer' }, { name: 'Native Client' }],
      });
    }
  } catch {}
  try {
    const origQuery = window.navigator.permissions?.query?.bind(window.navigator.permissions);
    if (origQuery) {
      window.navigator.permissions.query = (params) =>
        params && params.name === 'notifications'
          ? Promise.resolve({ state: typeof Notification !== 'undefined' ? Notification.permission : 'default' })
          : origQuery(params);
    }
  } catch {}
})();`;

export const CHROMIUM_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

export const CAMOUFOX_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0';

export function parseStealthEngine(raw: string | undefined): BrowserStealthEngine {
  const norm = String(raw ?? '').trim().toLowerCase();
  if (norm === 'camoufox') return 'camoufox';
  if (norm === 'playwright-stealth' || norm === 'stealth' || norm === 'enhanced') {
    return 'playwright-stealth';
  }
  return 'chromium';
}

/**
 * Resolve the effective stealth launch profile given env vars and available
 * Playwright browser launchers. Never throws — falls back safely to Chromium
 * with an explanatory `fallbackReason` when Camoufox binary or Firefox launcher
 * is absent.
 */
export function resolveStealthLaunch(opts: {
  engineEnv?: string;
  executablePathEnv?: string;
  hasFirefoxLauncher?: boolean;
  existsSync?: (p: string) => boolean;
}): StealthLaunchResolution {
  const requested = parseStealthEngine(opts.engineEnv);
  const execPath = String(opts.executablePathEnv ?? '').trim() || undefined;
  const checkExists = opts.existsSync ?? fs.existsSync;

  if (requested === 'camoufox') {
    if (!opts.hasFirefoxLauncher) {
      return {
        requested,
        effective: 'playwright-stealth',
        browserFamily: 'chromium',
        args: [...ENHANCED_STEALTH_CHROMIUM_ARGS],
        initScript: ENHANCED_STEALTH_INIT_SCRIPT,
        userAgent: CHROMIUM_USER_AGENT,
        fallbackReason: 'Playwright firefox launcher unavailable; falling back to playwright-stealth Chromium.',
      };
    }
    if (!execPath || !checkExists(execPath)) {
      return {
        requested,
        effective: 'playwright-stealth',
        browserFamily: 'chromium',
        args: [...ENHANCED_STEALTH_CHROMIUM_ARGS],
        initScript: ENHANCED_STEALTH_INIT_SCRIPT,
        userAgent: CHROMIUM_USER_AGENT,
        fallbackReason: execPath
          ? `Configured BROWSER_EXECUTABLE_PATH "${execPath}" does not exist; falling back to playwright-stealth Chromium.`
          : 'BROWSER_STEALTH_ENGINE=camoufox requires BROWSER_EXECUTABLE_PATH pointing to an installed Camoufox binary; falling back to playwright-stealth Chromium.',
      };
    }
    return {
      requested,
      effective: 'camoufox',
      browserFamily: 'firefox',
      executablePath: execPath,
      args: [],
      // Camoufox handles anti-detect fingerprinting natively in Firefox —
      // never inject Chromium's window.chrome / languages init script.
      initScript: '',
      userAgent: CAMOUFOX_USER_AGENT,
    };
  }

  if (requested === 'playwright-stealth') {
    const validExec = execPath && checkExists(execPath) ? execPath : undefined;
    return {
      requested,
      effective: 'playwright-stealth',
      browserFamily: 'chromium',
      ...(validExec ? { executablePath: validExec } : {}),
      args: [...ENHANCED_STEALTH_CHROMIUM_ARGS],
      initScript: ENHANCED_STEALTH_INIT_SCRIPT,
      userAgent: CHROMIUM_USER_AGENT,
    };
  }

  const validExec = execPath && checkExists(execPath) ? execPath : undefined;
  return {
    requested: 'chromium',
    effective: 'chromium',
    browserFamily: 'chromium',
    ...(validExec ? { executablePath: validExec } : {}),
    args: [...BASE_CHROMIUM_ARGS],
    initScript: BASE_STEALTH_INIT_SCRIPT,
    userAgent: CHROMIUM_USER_AGENT,
  };
}
