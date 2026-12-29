import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  BASE_CHROMIUM_ARGS,
  CAMOUFOX_USER_AGENT,
  CHROMIUM_USER_AGENT,
  ENHANCED_STEALTH_CHROMIUM_ARGS,
  parseStealthEngine,
  resolveStealthLaunch,
} from './stealth';

describe('browser stealth / Camoufox launch resolver', () => {
  it('defaults cleanly to hardened chromium', () => {
    assert.equal(parseStealthEngine(undefined), 'chromium');
    assert.equal(parseStealthEngine('unknown'), 'chromium');
    const res = resolveStealthLaunch({});
    assert.equal(res.effective, 'chromium');
    assert.equal(res.browserFamily, 'chromium');
    assert.deepEqual(res.args, [...BASE_CHROMIUM_ARGS]);
    assert.equal(res.userAgent, CHROMIUM_USER_AGENT);
  });

  it('activates enhanced playwright-stealth Chromium profile when requested', () => {
    const res = resolveStealthLaunch({ engineEnv: 'playwright-stealth' });
    assert.equal(res.effective, 'playwright-stealth');
    assert.equal(res.browserFamily, 'chromium');
    assert.deepEqual(res.args, [...ENHANCED_STEALTH_CHROMIUM_ARGS]);
    assert.match(res.initScript, /hardwareConcurrency/);
    assert.match(res.initScript, /navigator\.plugins/);
    assert.match(res.initScript, /typeof Notification !== 'undefined'/);
  });

  it('selects Camoufox on Firefox when launcher and binary exist', () => {
    const res = resolveStealthLaunch({
      engineEnv: 'camoufox',
      executablePathEnv: '/usr/local/bin/camoufox',
      hasFirefoxLauncher: true,
      existsSync: (p) => p === '/usr/local/bin/camoufox',
    });
    assert.equal(res.effective, 'camoufox');
    assert.equal(res.browserFamily, 'firefox');
    assert.equal(res.executablePath, '/usr/local/bin/camoufox');
    assert.equal(res.initScript, '');
    assert.equal(res.userAgent, CAMOUFOX_USER_AGENT);
    assert.equal(res.fallbackReason, undefined);
  });

  it('falls back safely to playwright-stealth Chromium when Camoufox binary or Firefox launcher is missing', () => {
    const missingBin = resolveStealthLaunch({
      engineEnv: 'camoufox',
      executablePathEnv: '/missing/camoufox',
      hasFirefoxLauncher: true,
      existsSync: () => false,
    });
    assert.equal(missingBin.effective, 'playwright-stealth');
    assert.equal(missingBin.browserFamily, 'chromium');
    assert.match(missingBin.fallbackReason ?? '', /does not exist/);

    const noExecPath = resolveStealthLaunch({
      engineEnv: 'camoufox',
      hasFirefoxLauncher: true,
    });
    assert.equal(noExecPath.effective, 'playwright-stealth');
    assert.equal(noExecPath.browserFamily, 'chromium');
    assert.match(noExecPath.fallbackReason ?? '', /BROWSER_EXECUTABLE_PATH/);

    const noFirefox = resolveStealthLaunch({
      engineEnv: 'camoufox',
      executablePathEnv: '/usr/local/bin/camoufox',
      hasFirefoxLauncher: false,
      existsSync: () => true,
    });
    assert.equal(noFirefox.effective, 'playwright-stealth');
    assert.match(noFirefox.fallbackReason ?? '', /firefox launcher unavailable/);
  });
});
