/**
 * SUP-1 × AGT-4 — saved-login reuse under the owner's approval rules, end to
 * end through the browser loop (the glm-loop.agt4-credentials harness: a
 * hosted session, a scripted model, the consent store mocked) with the REAL
 * rule gate fed injected rules.
 *
 * Pins:
 *  - an ASK rule outranks "Always for this site": the card is staged naming
 *    the rule (frame + pending row), the standing approval is never read, and
 *    nothing is typed before the answer;
 *  - an ALLOW rule signs in with no card;
 *  - a HAND OFF rule never reads the saved password and never stages the card:
 *    the run offers the takeover; when the person takes over and hands back the
 *    model gets the takeover note, and when nobody does it is told nothing was
 *    typed (no private form either);
 *  - an UNATTENDED run asks even with "Always for this site" (the card is
 *    marked as staged by a machine run), and signs in under an Allow rule;
 *  - no rule on a person's turn: today's behaviour (pinned in full by
 *    glm-loop.agt4-credentials.test.ts, which runs without any rule store).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: jest.fn(),
  stripThink: (s: string | null | undefined) => s || '',
}));
jest.mock('./router', () => ({
  __esModule: true,
  selectBrowserDriver: jest.fn(),
  selectLocalFallbackDriver: jest.fn(async () => null),
  freshLocalBrowserStatus: jest.fn(),
}));
jest.mock('../../digby/coding/credentials.service', () => {
  const kit = jest.requireActual('./agt4.testkit');
  return { __esModule: true, encryptValue: kit.fakeEncrypt, decryptValue: kit.fakeDecrypt };
});
const mockSaved = {
  findSavedLogin: jest.fn(),
  chatAllowsSave: jest.fn(),
  saveLogin: jest.fn(),
  revealSavedLoginSecret: jest.fn(),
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
}));

import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { runBrowserAgentSession, __setTakeoverOfferMsForTests } from './glm-loop';
import { __setControlStoreForTests, getTakeover, memoryControlStore, postRunControl, putTakeover } from './run-control';
import { __setActionGateDepsForTests } from '../action-rules/action-gate';
import type { PolicyRule } from '../action-rules/action-policy';
import { LOGIN_ORIGIN, TEST_EMAIL, TEST_PASSWORD, LOGIN_URL, capture, leakSurface, mkDriver, toolTurn } from './agt4.testkit';

const USER = 'user-sup1';
const CHAT = 'chat-sup1';
const SAVED = { id: 'sl_1', origin: LOGIN_ORIGIN, username: TEST_EMAIL, secretEnc: 'ciphertext' };
const LOGIN_PAGE = 'Sign in. Email [input#email] Password [input#pw] [button Sign in]';
const CRED_CALL = { fields: [{ kind: 'email', selector: '#email' }, { kind: 'password', selector: '#pw' }], submit_selector: 'button[type=submit]' };

let rules: PolicyRule[] = [];
const r = (scope: PolicyRule['scope'], match: string, decision: PolicyRule['decision']): PolicyRule => ({ id: `${scope}-${match}`, scope, match, decision });

/** What the model was sent, snapshotted at call time. */
let modelInputs: any[] = [];
function scriptModel() {
  const turns = [
    toolTurn('c1', 'navigate', { url: LOGIN_URL }),
    toolTurn('c2', 'request_credentials', CRED_CALL),
    toolTurn('c3', 'done', { message: 'Finished.' }),
  ];
  (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
    modelInputs.push(JSON.parse(JSON.stringify(opts.messages)));
    return turns.shift() ?? { content: 'done' };
  });
}
/** The tool message answering request_credentials. */
const credToolResult = (): string => {
  for (const msgs of modelInputs) {
    const m = msgs.find((x: any) => x.role === 'tool' && x.tool_call_id === 'c2');
    if (m) return m.content;
  }
  return '';
};

beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  modelInputs = [];
  rules = [];
  __setControlStoreForTests(memoryControlStore());
  __setTakeoverOfferMsForTests(60);
  __setActionGateDepsForTests({
    loadRules: async () => ({ isChild: false, rules }),
    loadPolicy: async () => ({}),
    utilityChat: async () => '{"applies": false}',
    isGhost: async () => false,
  });
  mockSaved.findSavedLogin.mockResolvedValue(SAVED);
  mockSaved.revealSavedLoginSecret.mockResolvedValue(TEST_PASSWORD);
  mockSaved.chatAllowsSave.mockResolvedValue(true);
  mockSaved.touchSavedLogin.mockResolvedValue(undefined);
  mockConsent.hasStandingApproval.mockResolvedValue(true); // "Always for this site" exists in every case below
  mockConsent.stageSavedLoginConfirmation.mockResolvedValue({ confirmationId: 'cf_rule', summary: 'Sign in to login.example.test as j•••@e•••.test?' });
  mockConsent.awaitSavedLoginDecision.mockResolvedValue('once');
});
afterAll(() => {
  __setControlStoreForTests(null);
  __setActionGateDepsForTests(null);
  __setTakeoverOfferMsForTests(2 * 60_000);
});

const run = (driver: any, sendEvent: (t: string, d: any) => void, extra: Record<string, unknown> = {}) => {
  (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'hosted' });
  return runBrowserAgentSession({ userId: USER, chatId: null, sessionKey: `chat:${CHAT}`, message: 'check my inbox', maxSteps: 6, deadlineMs: 120000, sendEvent, ...extra });
};

describe('a person’s turn', () => {
  it('ASK rule over "Always for this site": the card is staged naming the rule; nothing typed before the answer', async () => {
    rules = [r('category', 'saved_logins', 'ask')];
    const cap = capture();
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true, seq: cap.seq });
    scriptModel();
    await run(driver, cap.sendEvent);

    expect(mockConsent.hasStandingApproval).not.toHaveBeenCalled();
    expect(mockConsent.stageSavedLoginConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      userId: USER, chatId: CHAT, savedLoginId: 'sl_1', triggeredBy: 'Your rule: Signing in with saved logins → Ask',
    }));
    expect(mockConsent.stageSavedLoginConfirmation.mock.calls[0][0].machine).toBeUndefined();
    const card = cap.events.find((e) => e.d?.action === 'saved_login_confirm')!.d.savedLoginConfirm;
    expect(card.rule).toBe('Your rule: Signing in with saved logins → Ask');
    expect(cap.seq.indexOf('exec:type')).toBeGreaterThan(cap.seq.indexOf('event:browser-observation:saved_login_confirm'));
    expect(typed).toEqual([{ selector: '#email', text: TEST_EMAIL }, { selector: '#pw', text: TEST_PASSWORD }]); // answered "Allow once"
  });

  it('ALLOW rule: signs in with no card', async () => {
    rules = [r('category', 'saved_logins', 'allow')];
    mockConsent.hasStandingApproval.mockResolvedValue(false);
    const cap = capture();
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true });
    scriptModel();
    await run(driver, cap.sendEvent);
    expect(mockConsent.stageSavedLoginConfirmation).not.toHaveBeenCalled();
    expect(typed).toHaveLength(2);
    expect(cap.events.some((e) => e.t === 'progress' && /your approval rules allow it/.test(e.d.message))).toBe(true);
    expect(leakSurface([cap.events, modelInputs])).not.toContain(TEST_PASSWORD);
  });

  it('HAND OFF rule, nobody takes over: no card, the password is never read, nothing typed, no private form', async () => {
    rules = [r('category', 'saved_logins', 'handoff')];
    const cap = capture();
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true });
    scriptModel();
    await run(driver, cap.sendEvent);

    expect(mockSaved.revealSavedLoginSecret).not.toHaveBeenCalled();
    expect(mockConsent.stageSavedLoginConfirmation).not.toHaveBeenCalled();
    expect(mockConsent.hasStandingApproval).not.toHaveBeenCalled();
    expect(typed).toEqual([]);
    const offers = cap.events.filter((e) => e.d?.action === 'takeover').map((e) => [e.d.takeover.state, e.d.takeover.reason]);
    expect(offers).toEqual([['offered', 'sign_in'], ['ended', 'not_taken']]);
    expect(cap.events.some((e) => e.d?.action === 'credential_request')).toBe(false);
    expect(credToolResult()).toContain("The user's approval rules hand sign-ins with a saved login to them (Your rule: Signing in with saved logins → Hand off)");
    expect(credToolResult()).toContain('nothing was typed');
  });

  it('HAND OFF rule, the person takes over and hands back: the model gets the takeover note', async () => {
    rules = [r('category', 'saved_logins', 'handoff')];
    const cap = capture();
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE, LOGIN_PAGE, 'Inbox: 3 unread.'], takeover: true, credentials: true });
    scriptModel();
    const sendEvent = (t: string, d: any) => {
      cap.sendEvent(t, d);
      if (t === 'browser-observation' && d?.action === 'takeover') {
        if (d.takeover.state === 'offered') void putTakeover({ runId: d.runId, userId: USER, state: 'requested', requestedAt: Date.now(), lastActivityAt: Date.now() });
        if (d.takeover.state === 'active') void getTakeover(d.runId).then((t) => t && putTakeover({ ...t, state: 'handed_back' }));
      }
    };
    await run(driver, sendEvent);
    expect(cap.events.filter((e) => e.d?.action === 'takeover').map((e) => e.d.takeover.state)).toEqual(['offered', 'active', 'ended']);
    expect(credToolResult()).toContain('[Browser takeover]');
    expect(typed).toEqual([]);
    expect(mockSaved.revealSavedLoginSecret).not.toHaveBeenCalled();
  });

  it('HAND OFF on a browser that cannot be taken over: the private form is the way (the saved login is still unused)', async () => {
    rules = [r('category', 'saved_logins', 'handoff')];
    const cap = capture();
    const { driver } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: false, credentials: true });
    scriptModel();
    // The person answers the form with "Not now".
    const sendEvent = (t: string, d: any) => {
      cap.sendEvent(t, d);
      if (t === 'browser-observation' && d?.action === 'credential_request') void postRunControl(d.runId, { kind: 'credentials_cancel', requestId: d.credentialRequest.requestId });
    };
    await run(driver, sendEvent);
    expect(mockSaved.revealSavedLoginSecret).not.toHaveBeenCalled();
    expect(cap.events.some((e) => e.d?.action === 'takeover')).toBe(false);
    expect(cap.events.some((e) => e.t === 'progress' && /Sign in to login\.example\.test with the private form/.test(e.d.message))).toBe(true);
    expect(cap.events.some((e) => e.d?.action === 'credential_request')).toBe(true);
  });
});

describe('an unattended run', () => {
  it('no rule: asks even with "Always for this site", and the card is marked as a machine run’s', async () => {
    const cap = capture();
    const { driver } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true });
    scriptModel();
    await run(driver, cap.sendEvent, { unattended: true });
    expect(mockConsent.hasStandingApproval).not.toHaveBeenCalled();
    expect(mockConsent.stageSavedLoginConfirmation).toHaveBeenCalledWith(expect.objectContaining({ machine: true }));
    expect(mockConsent.stageSavedLoginConfirmation.mock.calls[0][0].triggeredBy).toBeUndefined();
    expect(cap.events.find((e) => e.d?.action === 'saved_login_confirm')!.d.savedLoginConfirm.rule).toBeUndefined();
  });

  it('an Allow rule: signs in with no card', async () => {
    rules = [r('category', 'saved_logins', 'allow')];
    const cap = capture();
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true });
    scriptModel();
    await run(driver, cap.sendEvent, { unattended: true });
    expect(mockConsent.stageSavedLoginConfirmation).not.toHaveBeenCalled();
    expect(typed).toHaveLength(2);
  });
});
