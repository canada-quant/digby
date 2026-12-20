/**
 * AGT-4 — the private credential form, end to end through the browser loop.
 *
 * The model calls request_credentials on a hosted session; the run emits a
 * `credential_request` frame; the "user" answers through the REAL HTTP handler
 * (submitCredentialsHandler — token check, encryption into the run's inbox);
 * the run decrypts, types the values through the driver, and the model is told
 * only "Credentials entered for …".
 *
 * Pins:
 *  - NEVER LEAKS: the values appear in no model message, no tool result, no SSE
 *    payload, not in the final answer / streamed chunks (the persisted
 *    transcript), not in any logger call, and not in plain text in the shared
 *    control store;
 *  - a page that echoes the username afterwards is scrubbed before the model
 *    sees it, and so is a final answer that repeats it;
 *  - SAVE RULES: "Save this login" saves only when the chat allows it — a ghost
 *    chat never saves, even when the client claims save:true;
 *  - SAVED-LOGIN REUSE: the confirm card is staged and shown BEFORE anything is
 *    typed; "Don't use" types nothing from the saved login; "Allow once" fills
 *    it; a standing "Always for this site" skips the card;
 *  - cancel types nothing; the tool is not offered on cloud / local drivers.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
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

import logger from '../../../utils/logger';
import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { runBrowserAgentSession, BROWSER_TOOL_SCHEMA } from './glm-loop';
import { __setControlStoreForTests, ControlStore, memoryControlStore } from './run-control';
import { submitCredentialsHandler, cancelCredentialsHandler } from './browser-agent.controller';
import {
  LOGIN_ORIGIN, LOGIN_URL, TEST_EMAIL, TEST_PASSWORD, capture, leakSurface, mkDriver, mkRes, toolTurn,
} from './agt4.testkit';

const USER = 'user-agt4';
const CHAT = 'chat-agt4';

let storeWrites: string[];
beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  modelInputs = [];
  const mem = memoryControlStore();
  storeWrites = [];
  const store: ControlStore = {
    ...mem,
    async set(k, v, t) { storeWrites.push(v); return mem.set(k, v, t); },
    async rPush(k, v, t) { storeWrites.push(v); return mem.rPush(k, v, t); },
  };
  __setControlStoreForTests(store);
  mockSaved.findSavedLogin.mockResolvedValue(null);
  mockSaved.chatAllowsSave.mockResolvedValue(true);
  mockSaved.saveLogin.mockResolvedValue({ id: 'sl_new' });
  mockSaved.touchSavedLogin.mockResolvedValue(undefined);
  mockConsent.hasStandingApproval.mockResolvedValue(false);
  mockConsent.stageSavedLoginConfirmation.mockResolvedValue({ confirmationId: 'cf_test', summary: 'Sign in to login.example.test as j•••@e•••.test?' });
});
afterAll(() => __setControlStoreForTests(null));

const LOGIN_PAGE = 'Sign in. Email [input#email] Password [input#pw] [button Sign in]';
const ECHO_PAGE = `Welcome back, ${TEST_EMAIL}! You have 3 unread messages.`;

const CRED_CALL = {
  fields: [{ kind: 'email', selector: '#email' }, { kind: 'password', selector: '#pw' }],
  submit_selector: 'button[type=submit]',
};

/** What the model was sent, snapshotted AT CALL TIME (the loop keeps mutating its array). */
let modelInputs: string[] = [];
function scriptModel(finalMessage = 'You are signed in; 3 unread messages.') {
  const turns = [
    toolTurn('c1', 'navigate', { url: LOGIN_URL }),
    toolTurn('c2', 'request_credentials', CRED_CALL),
    toolTurn('c3', 'get_content', { format: 'text' }),
    toolTurn('c4', 'done', { message: finalMessage }),
  ];
  (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
    modelInputs.push(JSON.stringify({ messages: opts.messages, tools: (opts.tools || []).map((t: any) => t.function.name) }));
    return turns.shift() ?? { content: 'done' };
  });
}

/** The "user": answers the form through the real HTTP handler. */
function answeringUser(cap: ReturnType<typeof capture>, answer: { values?: Record<string, string>; save?: boolean; cancel?: boolean; userId?: string }) {
  const responses: any[] = [];
  const sendEvent = (t: string, d: any) => {
    cap.sendEvent(t, d);
    if (t === 'browser-observation' && d?.action === 'credential_request') {
      const req: any = {
        user: { id: answer.userId ?? USER },
        params: { runId: d.runId },
        body: answer.cancel
          ? { requestId: d.credentialRequest.requestId, token: d.credentialRequest.token }
          : { requestId: d.credentialRequest.requestId, token: d.credentialRequest.token, values: answer.values, save: answer.save },
      };
      const res = mkRes();
      void (answer.cancel ? cancelCredentialsHandler : submitCredentialsHandler)(req, res, (e: any) => { throw e; }).then(() => responses.push(res));
    }
  };
  return { sendEvent, responses };
}

const run = (driver: any, sendEvent: (t: string, d: any) => void) => {
  (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'hosted' });
  return runBrowserAgentSession({ userId: USER, chatId: null, sessionKey: `chat:${CHAT}`, message: 'check my inbox', maxSteps: 8, deadlineMs: 120000, sendEvent });
};

describe('request_credentials — private form', () => {
  it('types the values into the named fields and never leaks them anywhere', async () => {
    const { driver, typed, clicked } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE, LOGIN_PAGE, ECHO_PAGE], takeover: true, credentials: true });
    scriptModel(`Signed in as ${TEST_EMAIL}; 3 unread messages.`); // a model repeating an echoed value
    const cap = capture();
    const user = answeringUser(cap, { values: { email: TEST_EMAIL, password: TEST_PASSWORD } });
    const r = await run(driver, user.sendEvent);

    expect(typed).toEqual([{ selector: '#email', text: TEST_EMAIL }, { selector: '#pw', text: TEST_PASSWORD }]);
    expect(clicked).toEqual(['button[type=submit]']);
    expect(user.responses[0].body).toEqual({ success: true, data: { accepted: true, saved: false } });

    // The model is offered the tool on this driver, and sees only the outcome line.
    expect(modelInputs).toHaveLength(4);
    expect(JSON.parse(modelInputs[0]).tools).toContain('request_credentials');
    const toolResults = JSON.parse(modelInputs[3]).messages.filter((m: any) => m.role === 'tool');
    const credResult = toolResults.find((m: any) => m.tool_call_id === 'c2');
    expect(credResult.content).toMatch(/^Credentials entered for login\.example\.test and the sign-in button was clicked\./);

    // The echo page is scrubbed before the model reads it.
    const echoed = toolResults.find((m: any) => m.tool_call_id === 'c3');
    expect(echoed.content).toContain('Welcome back, [credential]!');

    // Nothing anywhere carries a value.
    const surface = leakSurface([
      modelInputs,
      cap.events,
      r.finalResponse,
      cap.events.filter((e) => e.t === 'chunk'),
      (logger.info as jest.Mock).mock.calls, (logger.warn as jest.Mock).mock.calls,
      (logger.error as jest.Mock).mock.calls, (logger.debug as jest.Mock).mock.calls,
      storeWrites,
      user.responses.map((x) => x.body),
    ]);
    expect(surface).not.toContain(TEST_PASSWORD);
    expect(surface).not.toContain(TEST_EMAIL);
    expect(r.finalResponse).toBe('Signed in as [credential]; 3 unread messages.');

    // The frames the chat renders: the request (origin + fields, no values) and its resolution.
    const req = cap.events.find((e) => e.d?.action === 'credential_request')!.d;
    expect(req.credentialRequest).toMatchObject({ origin: LOGIN_ORIGIN, host: 'login.example.test', fields: ['email', 'password'], allowSave: true });
    expect(typeof req.credentialRequest.token).toBe('string');
    expect(cap.events.find((e) => e.d?.action === 'credential_request_resolved')!.d).toMatchObject({ outcome: 'entered', ok: true });
    expect(cap.events.find((e) => e.d?.action === 'credentials_entered')!.d.preview).toBe('Entered your sign-in details for login.example.test');
    expect(mockSaved.saveLogin).not.toHaveBeenCalled(); // not ticked
  });

  it('saves the login only when the user ticked "Save this login" in a chat that allows it', async () => {
    const { driver } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true });
    scriptModel();
    const cap = capture();
    const user = answeringUser(cap, { values: { email: TEST_EMAIL, password: TEST_PASSWORD }, save: true });
    await run(driver, user.sendEvent);
    expect(user.responses[0].body.data.saved).toBe(true);
    expect(mockSaved.saveLogin).toHaveBeenCalledTimes(1);
    expect(mockSaved.saveLogin).toHaveBeenCalledWith({ userId: USER, origin: LOGIN_ORIGIN, username: TEST_EMAIL, password: TEST_PASSWORD });
    expect(mockSaved.chatAllowsSave).toHaveBeenCalledWith(USER, CHAT);
  });

  it('a ghost chat never saves — no box offered, and a forced save:true is ignored', async () => {
    mockSaved.chatAllowsSave.mockResolvedValue(false);
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true });
    scriptModel();
    const cap = capture();
    const user = answeringUser(cap, { values: { email: TEST_EMAIL, password: TEST_PASSWORD }, save: true });
    await run(driver, user.sendEvent);
    expect(cap.events.find((e) => e.d?.action === 'credential_request')!.d.credentialRequest.allowSave).toBe(false);
    expect(user.responses[0].body.data.saved).toBe(false);
    expect(mockSaved.saveLogin).not.toHaveBeenCalled();
    expect(typed).toHaveLength(2); // the sign-in itself still happens
  });

  it('cancel types nothing and tells the model the user declined', async () => {
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true });
    scriptModel();
    const cap = capture();
    const user = answeringUser(cap, { cancel: true });
    await run(driver, user.sendEvent);
    expect(typed).toEqual([]);
    const tool = JSON.parse(modelInputs[2]).messages.find((m: any) => m.tool_call_id === 'c2');
    expect(tool.content).toMatch(/chose not to sign in to login\.example\.test/);
    expect(cap.events.find((e) => e.d?.action === 'credential_request_resolved')!.d.outcome).toBe('cancelled');
  });

  it('refuses a request when no page is open, and a malformed field list', async () => {
    const { driver } = mkDriver({ kind: 'hosted', takeover: true, credentials: true });
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(toolTurn('c1', 'request_credentials', CRED_CALL))
      .mockResolvedValueOnce(toolTurn('c2', 'request_credentials', { fields: [{ kind: 'ssn', selector: '#x' }] }))
      .mockResolvedValueOnce(toolTurn('c3', 'done', { message: 'stopped' }));
    const cap = capture();
    await run(driver, cap.sendEvent);
    const msgs = (glmChat as jest.Mock).mock.calls[2][0].messages;
    expect(msgs.find((m: any) => m.tool_call_id === 'c1').content).toMatch(/needs the sign-in page open first/);
    expect(msgs.find((m: any) => m.tool_call_id === 'c2').content).toMatch(/refused: unknown field kind/);
    expect(cap.events.some((e) => e.d?.action === 'credential_request')).toBe(false);
  });

  it('is not offered on the cloud or local drivers (their tool list is unchanged)', async () => {
    for (const kind of ['cloud', 'local'] as const) {
      jest.clearAllMocks();
      const { driver } = mkDriver({ kind, pages: ['A page.'] });
      (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind, reason: kind });
      (glmChat as jest.Mock)
        .mockResolvedValueOnce(toolTurn('c1', 'request_credentials', CRED_CALL))
        .mockResolvedValueOnce(toolTurn('c2', 'done', { message: 'ok' }));
      await runBrowserAgentSession({ userId: USER, chatId: null, message: 'x', maxSteps: 4, sendEvent: () => {} });
      const first = (glmChat as jest.Mock).mock.calls[0][0];
      expect(first.tools).toBe(BROWSER_TOOL_SCHEMA);
      const tool = (glmChat as jest.Mock).mock.calls[1][0].messages.find((m: any) => m.tool_call_id === 'c1');
      expect(tool.content).toMatch(/not available on this browser/);
    }
  });
});

describe('request_credentials — saved login reuse', () => {
  const SAVED = { id: 'sl_1', origin: LOGIN_ORIGIN, username: TEST_EMAIL, secretEnc: 'ciphertext' };

  it('shows the confirm card BEFORE typing, and "Allow once" fills the saved login', async () => {
    mockSaved.findSavedLogin.mockResolvedValue(SAVED);
    mockSaved.revealSavedLoginSecret.mockResolvedValue(TEST_PASSWORD);
    mockConsent.awaitSavedLoginDecision.mockResolvedValue('once');
    const cap = capture();
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true, seq: cap.seq });
    scriptModel();
    await run(driver, cap.sendEvent);

    expect(mockConsent.stageSavedLoginConfirmation).toHaveBeenCalledWith(expect.objectContaining({ userId: USER, chatId: CHAT, savedLoginId: 'sl_1', origin: LOGIN_ORIGIN }));
    const cardAt = cap.seq.indexOf('event:browser-observation:saved_login_confirm');
    const firstType = cap.seq.indexOf('exec:type');
    expect(cardAt).toBeGreaterThanOrEqual(0);
    expect(firstType).toBeGreaterThan(cardAt);
    expect(typed).toEqual([{ selector: '#email', text: TEST_EMAIL }, { selector: '#pw', text: TEST_PASSWORD }]);
    expect(mockSaved.touchSavedLogin).toHaveBeenCalledWith(USER, 'sl_1');
    // No private form when the saved login was used.
    expect(cap.events.some((e) => e.d?.action === 'credential_request')).toBe(false);
    const card = cap.events.find((e) => e.d?.action === 'saved_login_confirm')!.d.savedLoginConfirm;
    expect(card).toEqual({ confirmationId: 'cf_test', origin: LOGIN_ORIGIN, host: 'login.example.test', summary: 'Sign in to login.example.test as j•••@e•••.test?' });
    expect(leakSurface([cap.events, modelInputs])).not.toContain(TEST_PASSWORD);
    expect(leakSurface([cap.events, modelInputs])).not.toContain(TEST_EMAIL);
  });

  it('"Don\'t use" types nothing from the saved login (the form is offered instead)', async () => {
    mockSaved.findSavedLogin.mockResolvedValue(SAVED);
    mockSaved.revealSavedLoginSecret.mockResolvedValue(TEST_PASSWORD);
    mockConsent.awaitSavedLoginDecision.mockResolvedValue('deny');
    const cap = capture();
    const user = answeringUser(cap, { cancel: true });
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true });
    scriptModel();
    await run(driver, user.sendEvent);
    expect(mockSaved.revealSavedLoginSecret).not.toHaveBeenCalled();
    expect(typed).toEqual([]);
    expect(mockSaved.touchSavedLogin).not.toHaveBeenCalled();
    expect(cap.events.find((e) => e.d?.action === 'saved_login_confirm_resolved')!.d.decision).toBe('deny');
    expect(cap.events.some((e) => e.d?.action === 'credential_request')).toBe(true);
  });

  it('a standing "Always for this site" skips the card', async () => {
    mockSaved.findSavedLogin.mockResolvedValue(SAVED);
    mockSaved.revealSavedLoginSecret.mockResolvedValue(TEST_PASSWORD);
    mockConsent.hasStandingApproval.mockResolvedValue(true);
    const cap = capture();
    const { driver, typed } = mkDriver({ kind: 'hosted', pages: [LOGIN_PAGE], takeover: true, credentials: true });
    scriptModel();
    await run(driver, cap.sendEvent);
    expect(mockConsent.stageSavedLoginConfirmation).not.toHaveBeenCalled();
    expect(typed).toHaveLength(2);
  });
});
