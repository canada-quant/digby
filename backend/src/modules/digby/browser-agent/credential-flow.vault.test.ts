/**
 * Model-Blind Browser Vault Upgrade tests:
 *  - In-page login / OTP classifier script (null-prototype JS + per-op nonce stamps + finally cleanup)
 *  - Control classification (email, username, password excluding new/confirm, single + 6-box OTP)
 *  - Atomic origin re-assertion + fill-stability readback (500ms poll / 200ms stable + per-key fallback)
 *  - Live RFC 6238 TOTP minting via handleEnterCode / handleRequestCredentials (zero LLM leakage)
 *  - credentialFillCapable() for hosted, desktop (WKWebView sidebar), local, vs cloud
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'jwt-secret-for-vault-wave3d-tests';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../imessage/agent-link', () => ({
  __esModule: true,
  agentBroker: { dispatch: jest.fn() },
  agentVersionAtLeast: jest.fn(() => true),
}));

const mockSaved = {
  findSavedLogin: jest.fn(),
  chatAllowsSave: jest.fn(),
  saveLogin: jest.fn(),
  revealSavedLoginSecret: jest.fn(),
  generateSavedLoginTotp: jest.fn(),
  touchSavedLogin: jest.fn(),
};
jest.mock('./saved-logins.service', () => {
  const actual = jest.requireActual('./saved-logins.service');
  return {
    __esModule: true,
    ...actual,
    findSavedLogin: (...a: any[]) => mockSaved.findSavedLogin(...a),
    chatAllowsSave: (...a: any[]) => mockSaved.chatAllowsSave(...a),
    saveLogin: (...a: any[]) => mockSaved.saveLogin(...a),
    revealSavedLoginSecret: (...a: any[]) => mockSaved.revealSavedLoginSecret(...a),
    generateSavedLoginTotp: (...a: any[]) => mockSaved.generateSavedLoginTotp(...a),
    touchSavedLogin: (...a: any[]) => mockSaved.touchSavedLogin(...a),
  };
});

const mockConsent = {
  hasStandingApproval: jest.fn(),
  stageSavedLoginConfirmation: jest.fn(),
  awaitSavedLoginDecision: jest.fn(),
};
jest.mock('./saved-login-consent', () => ({
  __esModule: true,
  hasStandingApproval: (...a: any[]) => mockConsent.hasStandingApproval(...a),
  stageSavedLoginConfirmation: (...a: any[]) => mockConsent.stageSavedLoginConfirmation(...a),
  awaitSavedLoginDecision: (...a: any[]) => mockConsent.awaitSavedLoginDecision(...a),
  savedLoginReuseRule: (...a: any[]) => jest.requireActual('./saved-login-consent').savedLoginReuseRule(...a),
}));

import {
  buildAtomicFillScript,
  buildAtomicOriginCheckScript,
  buildFillReadbackScript,
  buildInPageLoginClassifierScript,
  buildUnstampScript,
  classifyLoginControls,
  credentialFillCapable,
  handleEnterCode,
  parseCredentialArgs,
  selectClassifiedFills,
  verifyFillStability,
  withVaultNonceCleanup,
  type CredentialRunContext,
  type InPageControlDescriptor,
} from './credential-flow';
import { DesktopSidebarDriver } from './desktop-sidebar-driver';
import { LocalBrowserDriver } from './local-driver';
import { HostedBrowserDriver } from './hosted-driver';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('credentialFillCapable — hosted, desktop (WKWebView sidebar), and local', () => {
  it('supports hosted, desktop, and local drivers while refusing third-party cloud proxies', () => {
    expect(credentialFillCapable('hosted')).toBe(true);
    expect(credentialFillCapable('desktop')).toBe(true);
    expect(credentialFillCapable('local')).toBe(true);
    expect(credentialFillCapable('cloud')).toBe(false);
    expect(credentialFillCapable(new DesktopSidebarDriver('u1'))).toBe(true);
    expect(credentialFillCapable(new LocalBrowserDriver('agent-1'))).toBe(true);
    expect(credentialFillCapable(new HostedBrowserDriver('session-1'))).toBe(true);
    expect(credentialFillCapable({ kind: 'cloud', credentialFillCapable: () => false })).toBe(false);
  });
});

describe('in-page login classifier & nonce stamp scripts', () => {
  it('emits strict-mode null-prototype JS with per-op nonce stamps and finally cleanup', async () => {
    const script = buildInPageLoginClassifierScript('abc12345');
    expect(script).toContain('"use strict"');
    expect(script).toContain('__proto__: null');
    expect(script).toContain('data-digby-vault-slot-');
    expect(script).toContain('abc12345');
    expect(script).toContain('shadowRoot');

    const unstamp = buildUnstampScript('abc12345');
    expect(unstamp).toContain('data-digby-vault-slot-abc12345');
    expect(unstamp).toContain('removeAttribute');

    // withVaultNonceCleanup runs cleanup in finally even when the fill throws!
    const cleaned: string[] = [];
    await expect(
      withVaultNonceCleanup(
        'deadbeef',
        async () => { throw new Error('page crashed'); },
        async (js, nonce) => { cleaned.push(`${nonce}:${js.includes('removeAttribute')}`); },
      ),
    ).rejects.toThrow('page crashed');
    expect(cleaned).toEqual(['deadbeef:true']);
  });

  it('classifies email, username, current-password (excluding new/confirm), and single or 6-box split OTP', () => {
    const controls: InPageControlDescriptor[] = [
      { index: 0, type: 'email', name: 'user_email', label: 'Email address', autocomplete: 'email', formIndex: 0, maxLength: null },
      { index: 1, type: 'password', name: 'new_pw', label: 'New Password', autocomplete: 'new-password', formIndex: 0, maxLength: null },
      { index: 2, type: 'password', name: 'confirm_pw', label: 'Confirm Password', autocomplete: '', formIndex: 0, maxLength: null },
      { index: 3, type: 'password', name: 'pw', label: 'Password', autocomplete: 'current-password', formIndex: 0, maxLength: null },
      { index: 4, type: 'text', name: 'otp_1', label: 'Verification code', autocomplete: 'one-time-code', formIndex: 1, maxLength: 1 },
      { index: 5, type: 'text', name: 'otp_2', label: 'Verification code', autocomplete: 'one-time-code', formIndex: 1, maxLength: 1 },
      { index: 6, type: 'text', name: 'otp_3', label: 'Verification code', autocomplete: 'one-time-code', formIndex: 1, maxLength: 1 },
      { index: 7, type: 'text', name: 'otp_4', label: 'Verification code', autocomplete: 'one-time-code', formIndex: 1, maxLength: 1 },
      { index: 8, type: 'text', name: 'otp_5', label: 'Verification code', autocomplete: 'one-time-code', formIndex: 1, maxLength: 1 },
      { index: 9, type: 'text', name: 'otp_6', label: 'Verification code', autocomplete: 'one-time-code', formIndex: 1, maxLength: 1 },
    ];
    const classified = classifyLoginControls(controls);
    expect(classified.find((c) => c.control.index === 1)).toBeUndefined(); // new-password excluded
    expect(classified.find((c) => c.control.index === 2)).toBeUndefined(); // confirm password excluded
    expect(classified.find((c) => c.control.index === 3)).toMatchObject({ token: 'current-password', score: 100 });

    const fills = selectClassifiedFills(
      classified,
      [
        { kind: 'email', selector: '', autoDetect: true },
        { kind: 'password', selector: '', autoDetect: true },
        { kind: 'otp', selector: '', autoDetect: true },
      ],
      { email: 'alice@example.test', password: 'secret', otp: '123456' },
    );
    expect(fills).toEqual([
      { index: 0, token: 'email', value: 'alice@example.test', kind: 'email' },
      { index: 3, token: 'current-password', value: 'secret', kind: 'password' },
      { index: 4, token: 'one-time-code', value: '1', kind: 'otp' },
      { index: 5, token: 'one-time-code', value: '2', kind: 'otp' },
      { index: 6, token: 'one-time-code', value: '3', kind: 'otp' },
      { index: 7, token: 'one-time-code', value: '4', kind: 'otp' },
      { index: 8, token: 'one-time-code', value: '5', kind: 'otp' },
      { index: 9, token: 'one-time-code', value: '6', kind: 'otp' },
    ]);
  });

  it('parseCredentialArgs allows omitting selector (autoDetect: true)', () => {
    const parsed = parseCredentialArgs({ fields: [{ kind: 'email' }, { kind: 'password' }] });
    expect(parsed).toEqual({
      fields: [
        { kind: 'email', selector: '', autoDetect: true },
        { kind: 'password', selector: '', autoDetect: true },
      ],
    });
  });
});

describe('atomic origin re-assertion & fill-stability readback', () => {
  it('embeds synchronous origin guards and null-prototype verdicts in fill & readback scripts', () => {
    const originJs = buildAtomicOriginCheckScript('https://accounts.example.test');
    expect(originJs).toContain('window.location.origin !== "https://accounts.example.test"');
    expect(originJs).toContain('__proto__: null');

    const fillJs = buildAtomicFillScript([{ index: 3, token: 'current-password', value: 'pw' }], 'https://accounts.example.test', 'n1');
    expect(fillJs).toContain('origin_changed');
    expect(fillJs).toContain('HTMLInputElement.prototype');

    const verifyJs = buildFillReadbackScript([{ index: 3, token: 'current-password', value: 'pw' }], 'https://accounts.example.test', 'n1', { unstamp: true });
    expect(verifyJs).toContain('origin_changed');
    expect(verifyJs).toContain('landed, reverted, missing');
  });

  it('passes once values remain landed across 200ms within the 500ms budget', async () => {
    let clock = 1000;
    const res = await verifyFillStability({
      expectedCount: 2,
      targetIndices: [0, 3],
      nowMs: () => clock,
      sleep: async (ms) => { clock += ms; },
      probeOnce: async () => ({ landed: 2, reverted: 0, missing: [] }),
    });
    expect(res).toMatchObject({ stable: true, originChanged: false, reverted: 0, fallback: null });
    expect(clock - 1000).toBe(200);
  });

  it('returns per-key typing fallback descriptor when a controlled input reverts values', async () => {
    let clock = 0;
    const res = await verifyFillStability({
      expectedCount: 2,
      targetIndices: [0, 3],
      nowMs: () => clock,
      sleep: async (ms) => { clock += ms; },
      probeOnce: async () => ({ landed: 1, reverted: 1, missing: [] }),
    });
    expect(res.stable).toBe(false);
    expect(res.reverted).toBe(1);
    expect(res.fallback).toEqual({
      strategy: 'clear_and_type_per_key',
      reason: 'value_reverted',
      clearFirst: true,
      interKeyDelayMs: 25,
      targetIndices: [0, 3],
    });
  });

  it('aborts immediately without fallback when origin changes mid-readback', async () => {
    const res = await verifyFillStability({
      expectedCount: 1,
      probeOnce: async () => ({ refused: 'origin_changed', found: 'https://evil.test', landed: 0, reverted: 0, missing: [] }),
    });
    expect(res).toMatchObject({ stable: false, originChanged: true, fallback: null, attempts: 1 });
  });
});

describe('model-blind TOTP minting in handleEnterCode', () => {
  it('mints live 2FA code from saved TOTP secret, types it with tab pinning, scrubs it from output, and never leaks it', async () => {
    const LIVE_CODE = '654321';
    mockSaved.findSavedLogin.mockResolvedValue({
      id: 'sl_totp_1',
      origin: 'https://vault.example.test',
      username: 'alice@example.test',
      secretEnc: 'enc-pw',
      totpSecretEnc: 'enc-totp',
      allowUnattended: false,
    });
    mockSaved.generateSavedLoginTotp.mockResolvedValue({ code: LIVE_CODE, remainingSec: 22, periodSec: 30, counter: 100, algorithm: 'SHA1', digits: 6 });
    mockConsent.hasStandingApproval.mockResolvedValue(true);

    const actions: any[] = [];
    const events: any[] = [];
    const knownValues = new Set<string>();
    const ctx: CredentialRunContext = {
      runId: 'run-totp-1',
      userId: 'user-1',
      chatId: 'chat-1',
      driverKind: 'desktop',
      pinnedTabId: 'tab-42',
      driver: {
        kind: 'desktop',
        isAvailable: async () => true,
        close: async () => {},
        credentialFillCapable: () => true,
        execute: async (action) => {
          actions.push(action);
          return { ok: true, driver: 'desktop', action: action.name, url: 'https://vault.example.test/2fa' };
        },
      },
      sendEvent: (t, d) => events.push({ t, d }),
      knownValues,
      currentUrl: () => 'https://vault.example.test/2fa',
      ensureRegistered: async () => {},
      onUserWait: () => {},
      emitLiveFrame: async () => {},
    };

    const reply = await handleEnterCode(ctx, { submit_selector: 'button.verify' });
    expect(reply).toContain('Minted a live 2FA code');
    expect(reply).not.toContain(LIVE_CODE);
    expect(knownValues.has(LIVE_CODE)).toBe(true);
    expect(JSON.stringify(events)).not.toContain(LIVE_CODE);
    expect(actions.find((a) => a.name === 'type')).toMatchObject({ text: LIVE_CODE, tabId: 'tab-42' });
    expect(actions.find((a) => a.name === 'click')).toMatchObject({ selector: 'button.verify', tabId: 'tab-42' });
  });
});
