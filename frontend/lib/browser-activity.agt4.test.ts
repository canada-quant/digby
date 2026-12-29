/**
 * AGT-4 — the browser-activity reducer's run-control frames.
 *
 * Pins: a takeover-capable run's frames record the run (id + capable); the
 * takeover lifecycle (offered → active → ended) is tracked without log rows; the
 * private sign-in form and the saved-login card appear and clear on their
 * resolution frames (never on another request's); malformed control frames are
 * no-ops; a new run id starts clean; and frames WITHOUT any AGT-4 field leave
 * the state shape exactly as before (parity).
 */

import { describe, expect, it } from 'vitest';
import { EMPTY_BROWSER_ACTIVITY, browserActionLabel, reduceBrowserActivity, type BrowserActivityState } from './browser-activity';

const RUN = 'br_11111111-1111-4111-8111-111111111111';
const NAV = { action: 'navigate', ok: true, url: 'https://app.example.test/', driver: 'hosted', preview: 'Home', runId: RUN, takeover: { capable: true } };
const REQ = {
  action: 'credential_request', ok: true, url: 'https://login.example.test', driver: 'hosted', runId: RUN,
  credentialRequest: { requestId: 'cr_1', token: 'tok', origin: 'https://login.example.test', host: 'login.example.test', fields: ['email', 'password', 'bogus'], allowSave: true, expiresAt: 99 },
};

const fold = (frames: any[], s: BrowserActivityState = EMPTY_BROWSER_ACTIVITY) => frames.reduce((acc, f, i) => reduceBrowserActivity(acc, f, 1000 + i), s);

describe('run info', () => {
  it('a takeover-capable frame records the run; the log row is unchanged', () => {
    const s = fold([NAV]);
    expect(s.run).toEqual({ runId: RUN, takeoverCapable: true, takeover: 'none' });
    expect(s.entries).toHaveLength(1);
    expect(s.entries[0]).toMatchObject({ action: 'navigate', ok: true });
  });

  it('tracks offered → active → ended without adding log rows', () => {
    let s = fold([NAV]);
    s = reduceBrowserActivity(s, { action: 'takeover', ok: true, runId: RUN, takeover: { capable: true, state: 'offered', reason: 'captcha' } });
    expect(s.run).toMatchObject({ takeover: 'offered', takeoverReason: 'captcha' });
    s = reduceBrowserActivity(s, { action: 'takeover', ok: true, runId: RUN, takeover: { capable: true, state: 'active' } });
    expect(s.run?.takeover).toBe('active');
    s = reduceBrowserActivity(s, { action: 'takeover', ok: true, runId: RUN, takeover: { capable: true, state: 'ended', reason: 'handed_back' } });
    expect(s.run?.takeover).toBe('none');
    expect(s.entries).toHaveLength(1);
  });

  it('a run that moved to a browser without takeover stops offering it', () => {
    let s = fold([NAV]);
    s = reduceBrowserActivity(s, { action: 'takeover', ok: true, runId: RUN, driver: 'local', takeover: { capable: false, state: 'ended', reason: 'switched' } });
    expect(s.run).toMatchObject({ takeoverCapable: false, takeover: 'none' });
  });

  it('a new run id starts clean', () => {
    let s = fold([NAV, { action: 'takeover', ok: true, runId: RUN, takeover: { capable: true, state: 'active' } }]);
    s = reduceBrowserActivity(s, { ...NAV, runId: 'br_22222222-2222-4222-8222-222222222222' });
    expect(s.run).toEqual({ runId: 'br_22222222-2222-4222-8222-222222222222', takeoverCapable: true, takeover: 'none' });
  });

  it('a computer_task frame clears any stale browser takeover run', () => {
    let s = fold([NAV]);
    expect(s.run?.takeoverCapable).toBe(true);
    s = reduceBrowserActivity(s, {
      action: 'screenshot', ok: true, driver: 'computer', app: 'Digby', screenshotBase64: '/9j/', mime: 'image/jpeg',
    }, 2000);
    expect(s.currentDriver).toBe('computer');
    expect(s.run).toBeUndefined();
  });
});

describe('private sign-in form frames', () => {
  it('shows the request (known fields only) and clears it on its own resolution', () => {
    let s = fold([NAV, REQ]);
    expect(s.credentialRequest).toEqual({ runId: RUN, requestId: 'cr_1', token: 'tok', origin: 'https://login.example.test', host: 'login.example.test', fields: ['email', 'password'], allowSave: true, expiresAt: 99 });
    expect(s.entries).toHaveLength(1); // no log row for the request
    s = reduceBrowserActivity(s, { action: 'credential_request_resolved', ok: true, runId: RUN, requestId: 'cr_other', outcome: 'entered' });
    expect(s.credentialRequest).toBeDefined();
    s = reduceBrowserActivity(s, { action: 'credential_request_resolved', ok: true, runId: RUN, requestId: 'cr_1', outcome: 'entered' });
    expect(s.credentialRequest).toBeUndefined();
  });

  it('a malformed request is a no-op (same state object)', () => {
    const s = fold([NAV]);
    expect(reduceBrowserActivity(s, { ...REQ, credentialRequest: { requestId: 'cr_1', fields: [] } })).toBe(s);
    expect(reduceBrowserActivity(s, { ...REQ, runId: undefined })).toBe(s);
  });

  it('the request survives ordinary frames until resolved', () => {
    const s = fold([NAV, REQ, { action: 'screenshot', ok: true, live: true, url: 'https://login.example.test/', driver: 'hosted', screenshotBase64: 'AAAA', runId: RUN, takeover: { capable: true } }]);
    expect(s.credentialRequest?.requestId).toBe('cr_1');
    expect(s.screenshot?.src).toBe('data:image/png;base64,AAAA');
  });

  it('labels the fill step without any value', () => {
    expect(browserActionLabel({ action: 'credentials_entered' })).toBe('Entered your sign-in details');
  });
});

describe('saved-login card frames', () => {
  it('shows the card and clears it on its own resolution', () => {
    let s = fold([NAV, { action: 'saved_login_confirm', ok: true, runId: RUN, savedLoginConfirm: { confirmationId: 'cf_1', origin: 'https://login.example.test', host: 'login.example.test', summary: 'Sign in to login.example.test as j•••@e•••.test?' } }]);
    expect(s.savedLoginConfirm).toEqual({ runId: RUN, confirmationId: 'cf_1', origin: 'https://login.example.test', host: 'login.example.test', summary: 'Sign in to login.example.test as j•••@e•••.test?' });
    s = reduceBrowserActivity(s, { action: 'saved_login_confirm_resolved', ok: true, runId: RUN, confirmationId: 'cf_1', decision: 'once' });
    expect(s.savedLoginConfirm).toBeUndefined();
  });

  it('SUP-1: carries the approval rule that made Digby ask (and only a string one)', () => {
    const card = { confirmationId: 'cf_2', origin: 'https://login.example.test', host: 'login.example.test', summary: 'Sign in?' };
    const s = fold([NAV, { action: 'saved_login_confirm', ok: true, runId: RUN, savedLoginConfirm: { ...card, rule: 'Your rule: Signing in with saved logins → Ask' } }]);
    expect(s.savedLoginConfirm?.rule).toBe('Your rule: Signing in with saved logins → Ask');
    const t = fold([NAV, { action: 'saved_login_confirm', ok: true, runId: RUN, savedLoginConfirm: { ...card, rule: { html: '<b>x</b>' } } }]);
    expect(t.savedLoginConfirm && 'rule' in t.savedLoginConfirm).toBe(false);
  });
});

describe('parity — frames with no AGT-4 fields', () => {
  it('leave the state shape exactly as before (no run / request keys at all)', () => {
    const s = fold([
      { action: 'navigate', ok: true, url: 'https://example.com/', driver: 'cloud', preview: 'x' },
      { action: 'screenshot', ok: true, live: true, url: 'https://example.com/', driver: 'cloud', screenshotBase64: 'AAAA' },
    ]);
    expect(Object.keys(s).sort()).toEqual(['currentApp', 'currentDriver', 'currentUrl', 'entries', 'screenshot']);
  });
});
