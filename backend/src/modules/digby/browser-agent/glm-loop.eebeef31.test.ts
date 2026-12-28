/** Ticket eebeef31 — a raw driver error (obs.error) reached the model, the chat's
 *  browser-observation frame and the sidebar fault line without reduction. Model-facing
 *  surfaces go through reduceErrorText; the one-line fault surfaces through safeLoadError;
 *  a raw page URL (obs.url) through safePageLoadUrl.
 *
 *  `scrub()` only redacts values the run itself typed, so a driver error that repeats
 *  the TARGET URL — with its userinfo, query or OAuth code — passed through whole.
 *  Every reader of obs.error on an output surface now goes through safeLoadError.
 */

const mockDispatch = jest.fn();
// agent-link's import graph reaches config/env (process.exit(1) without env).
jest.mock('../imessage/agent-link', () => ({
  __esModule: true,
  agentBroker: { dispatch: (...a: any[]) => mockDispatch(...a) },
  agentVersionAtLeast: () => false,
}));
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
jest.mock('../coding/credentials.service', () => {
  const kit = jest.requireActual('./agt4.testkit');
  return { __esModule: true, encryptValue: kit.fakeEncrypt, decryptValue: kit.fakeDecrypt };
});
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
jest.mock('./saved-login-consent', () => ({
  __esModule: true,
  hasStandingApproval: (...a: any[]) => mockConsent.hasStandingApproval(...a),
  stageSavedLoginConfirmation: (...a: any[]) => mockConsent.stageSavedLoginConfirmation(...a),
  awaitSavedLoginDecision: (...a: any[]) => mockConsent.awaitSavedLoginDecision(...a),
  savedLoginReuseRule: (...a: any[]) => jest.requireActual('./saved-login-consent').savedLoginReuseRule(...a),
}));

import logger from '../../../utils/logger';
import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { runBrowserAgentSession } from './glm-loop';
import { __clearLinkRefs, reduceErrorText, reduceObsUrl, reduceObsUrls, resolveLinkRef, safeLoadError, safePageLoadUrl, withLinkRefs } from './report-guard';
import { LocalBrowserDriver } from './local-driver';
import { __setControlStoreForTests, memoryControlStore } from './run-control';
import { __setDesktopSidebarStoreForTests } from './desktop-sidebar-relay';
import { HostedBrowserDriver } from './hosted-driver';
import { submitCredentialsHandler } from './browser-agent.controller';
import { capture, leakSurface, mkDriver, mkRes, toolTurn, TEST_EMAIL, TEST_PASSWORD } from './agt4.testkit';

const SECRET_URL = 'https://alice:PW-SECRET@example.test/login?code=OAUTH-SECRET';
const RAW_ERROR = `Navigation failed for ${SECRET_URL} (host unreachable)`;
const REDUCED = 'Navigation failed for https://example.test/login?… (host unreachable)';

// the hosted browser service's HTTP edge: the real session-browser-client and the real
// HostedBrowserDriver run under it (review round 11)
const mockHttp = { get: jest.fn(), post: jest.fn() };
jest.mock('axios', () => {
  const mkInstance = () => ({ get: (...a: any[]) => mockHttp.get(...a), post: (...a: any[]) => mockHttp.post(...a) });
  return { __esModule: true, default: { create: mkInstance } };
});

const mockSaved = {
  findSavedLogin: jest.fn(), chatAllowsSave: jest.fn(), saveLogin: jest.fn(),
  revealSavedLoginSecret: jest.fn(), touchSavedLogin: jest.fn(),
};
const mockConsent = {
  hasStandingApproval: jest.fn(), stageSavedLoginConfirmation: jest.fn(), awaitSavedLoginDecision: jest.fn(),
};

let modelInputs: string[];
const script = (turns: any[]) => {
  modelInputs = [];
  (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
    modelInputs.push(JSON.stringify(opts.messages));
    return turns.shift() ?? { content: 'done' };
  });
};
const toolResult = (input: string, id: string) =>
  JSON.parse(input).find((m: any) => m.role === 'tool' && m.tool_call_id === id)?.content;

beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  __setControlStoreForTests(memoryControlStore());
  __setDesktopSidebarStoreForTests(memoryControlStore());
  mockSaved.findSavedLogin.mockResolvedValue(null);
  mockSaved.chatAllowsSave.mockResolvedValue(true);
  mockConsent.hasStandingApproval.mockResolvedValue(false);
});
afterAll(() => {
  __setControlStoreForTests(null);
  __setDesktopSidebarStoreForTests(null);
});

/** A driver whose navigate fails with a credential-bearing URL in the error text. */
function mkFailingDriver(kind: 'local' | 'desktop', fail: 'always' | 'first') {
  let navigates = 0;
  const driver: any = {
    kind,
    isAvailable: jest.fn(async () => true),
    execute: jest.fn(async (a: any) => {
      if (a.name === 'navigate') {
        navigates++;
        if (fail === 'always' || navigates === 1) return { ok: false, driver: kind, action: 'navigate', error: RAW_ERROR };
      }
      return { ok: true, driver: kind, action: a.name, url: 'https://example.test/', content: 'A page.' };
    }),
    close: jest.fn(async () => {}),
  };
  return driver;
}

describe('eebeef31 — a driver error never repeats the URL\'s secrets', () => {
  it('the model tool result (observationForModel) carries the reduced error', async () => {
    const driver = mkFailingDriver('local', 'first');
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'local', reason: 'test' });
    script([toolTurn('c1', 'navigate', { url: 'https://example.test/' }), toolTurn('c2', 'done', { message: 'The page failed to load.' })]);
    const cap = capture();
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: null, message: 'open it', maxSteps: 4, deadlineMs: 60000, sendEvent: cap.sendEvent } as any);

    const result = toolResult(modelInputs[1], 'c1');
    expect(result).toContain(`error=${REDUCED}`);
    expect(leakSurface([modelInputs, cap.events, r.finalResponse])).not.toContain('PW-SECRET');
    expect(leakSurface([cap.events])).not.toContain('OAUTH-SECRET');
  });

  it('the browser-observation frame carries the reduced error as its preview', async () => {
    const driver = mkFailingDriver('local', 'first');
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'local', reason: 'test' });
    script([toolTurn('c1', 'navigate', { url: 'https://example.test/' }), toolTurn('c2', 'done', { message: 'The page failed to load.' })]);
    const cap = capture();
    await runBrowserAgentSession({ userId: 'u1', chatId: null, message: 'open it', maxSteps: 4, deadlineMs: 60000, sendEvent: cap.sendEvent } as any);

    const frame = cap.events.find((e) => e.t === 'browser-observation' && e.d?.action === 'navigate')!.d;
    expect(frame.preview).toBe(`⚠️ ${REDUCED}`);
  });

  it('the sidebar "not responding" fault line (desktop) carries the reduced error', async () => {
    const driver = mkFailingDriver('desktop', 'always');
    driver.execute.mockImplementation(async (a: any) => ({
      ok: false, driver: 'desktop', action: a.name,
      error: `Digby macOS sidebar browser did not respond within 25s: ${SECRET_URL}`,
    }));
    (selectBrowserDriver as jest.Mock).mockResolvedValue({
      driver, kind: 'desktop', reason: 'test', localStatus: 'connected (Digby macOS native sidebar browser)',
    });
    script([
      toolTurn('c1', 'navigate', { url: 'https://example.test/' }),
      toolTurn('c2', 'get_content', { format: 'text' }),
      toolTurn('c3', 'done', { message: 'should never be reached' }),
    ]);
    const cap = capture();
    await runBrowserAgentSession({ userId: 'u1', chatId: null, message: 'open it', maxSteps: 6, deadlineMs: 60000, sendEvent: cap.sendEvent } as any);

    const fault = cap.events.find((e) => e.t === 'progress' && /not responding/.test(e.d?.message ?? ''));
    expect(fault).toBeDefined();
    expect(fault!.d.message).toContain('within 25s: https://example.test/login?…');
    expect(leakSurface([modelInputs, cap.events])).not.toContain('PW-SECRET');
  });

  it('credential-flow.ts: a failed submit click reports the reduced error to the model', async () => {
    const { driver } = mkDriver({ kind: 'hosted', pages: ['Sign in. Email [input#email] Password [input#pw] [button Sign in]'], takeover: true, credentials: true });
    driver.execute.mockImplementation(async (a: any) => {
      if (a.name === 'navigate' || a.name === 'get_content') return { ok: true, driver: 'hosted', action: a.name, url: 'https://login.example.test/signin', content: 'Sign in. Email [input#email] Password [input#pw] [button Sign in]' };
      if (a.name === 'type') return { ok: true, driver: 'hosted', action: 'type', url: 'https://login.example.test/signin' };
      return { ok: false, driver: 'hosted', action: 'click', error: `Click failed on ${SECRET_URL}` };
    });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'test' });
    script([
      toolTurn('c1', 'navigate', { url: 'https://login.example.test/signin' }),
      toolTurn('c2', 'request_credentials', { fields: [{ kind: 'email', selector: '#email' }, { kind: 'password', selector: '#pw' }], submit_selector: 'button[type=submit]' }),
      toolTurn('c3', 'done', { message: 'Could not finish signing in.' }),
    ]);
    const cap = capture();
    const sendEvent = (t: string, d: any) => {
      cap.sendEvent(t, d);
      if (t === 'browser-observation' && d?.action === 'credential_request') {
        const req: any = {
          user: { id: 'u1' }, params: { runId: d.runId },
          body: { requestId: d.credentialRequest.requestId, token: d.credentialRequest.token, values: { email: TEST_EMAIL, password: TEST_PASSWORD } },
        };
        void submitCredentialsHandler(req, mkRes(), (e: any) => { throw e; });
      }
    };
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: 'chat-1', message: 'sign in', maxSteps: 6, deadlineMs: 60000, sendEvent } as any);

    const result = toolResult(modelInputs[2], 'c2');
    expect(result).toMatch(/^Credentials entered for login\.example\.test, but the sign-in button could not be clicked: Click failed on https:\/\/example\.test\/login\?…/);
    expect(leakSurface([modelInputs, cap.events, r.finalResponse])).not.toContain('PW-SECRET');
    expect(leakSurface([cap.events])).not.toContain('OAUTH-SECRET');
  });
});

describe('eebeef31 — review round: the reducer fails closed, and the local-driver reader', () => {
  it('reduceErrorText: an apostrophe in userinfo, a query value or a fragment leaves no secret behind', () => {
    for (const broken of [
      `https://alice:PW'SECRET@example.test/login?code=OAUTH-SECRET`,
      `https://example.test/callback?code=OAUTH'SECRET`,
      `https://example.test/callback#token=JWT'SECRET`,
    ]) {
      expect(reduceErrorText(`Navigation failed for ${broken}`)).not.toMatch(/SECRET|alice/);
    }
  });

  it('reduceErrorText: a scheme-less URL — dotted, IPv4 or localhost — is reduced', () => {
    for (const bare of [
      'www.example.test/login?code=OAUTH-SECRET',
      '127.0.0.1:8080/callback?code=OAUTH-SECRET',
      'localhost/callback?code=OAUTH-SECRET',
      'localhost:3000/callback#token=JWT-SECRET',
      "www.example.test/callback?code=OAUTH'SECRET", "127.0.0.1:8080/callback?code=OAUTH'SECRET", "localhost/callback?code=OAUTH'SECRET",
      '[::1]/callback?code=OAUTH-SECRET', 'myapp:callback?code=yO89 xRFN 8pO9 zBEg Iid7 XXZm',
      'https://example.test/callback?code=Z7k zTJ2 uVr MfbL SQF Bktp rdn', 'myapp:callback/reset/Z7k zTJ2 uVr MfbL SQF Bktp rdn',
      'https://example.test/cb?code=yO89 xRFN 8pO9 zBEg Iid7 XXZm', "myapp:callback?code=OAUTH' 9f8B-SECRET-7Q",
      '//bob:PW-SECRET@example.test/x?token=JWT-SECRET',
    ]) {
      expect(reduceErrorText(`Navigation failed for ${bare}`)).not.toContain('SECRET');
    }
  });

  it('reduceErrorText: a custom-scheme callback URL with a path, query or fragment is reduced', () => {
    for (const cb of [
      'myapp:callback?code=OAUTH-SECRET', 'myapp:callback#OAUTH-SECRET', 'myapp:callback/OAUTH-SECRET', 'myapp:/callback/OAUTH-SECRET',
      "myapp:callback?code=OAUTH'SECRET", "myapp:callback#token=JWT'SECRET", "myapp:callback/OAUTH'SECRET",
      'myapp:callback=foo?code=OAUTH-SECRET', 'myapp:callback=foo#9f8B-SECRET-7Q',
    ]) {
      expect(reduceErrorText(`redirect failed for ${cb}`)).not.toContain('SECRET');
    }
  });

  it('reduceErrorText: an error label is not a URL and passes through unchanged', () => {
    expect(reduceErrorText('Invalid selector:button[type=submit]')).toBe('Invalid selector:button[type=submit]');
    expect(reduceErrorText('Locator:css=#email')).toBe('Locator:css=#email');
    expect(reduceErrorText('Error:foo.bar')).toBe('Error:foo.bar');
    expect(reduceErrorText('Error in index.js while loading parser.ts')).toBe('Error in index.js while loading parser.ts');
    expect(reduceErrorText('Error in C:/Users/test/project/file.ts')).toBe('Error in C:/Users/test/project/file.ts');
    expect(reduceErrorText('Timed out after 25000ms')).toBe('Timed out after 25000ms');
  });

  it('local-driver: a thrown navigation failure is reduced in the log line and the returned error', async () => {
    mockDispatch.mockRejectedValue(new Error(`Navigation failed for ${SECRET_URL}`));
    try {
      const d = new LocalBrowserDriver('agent-1', '0.9.40');
      const obs = await d.execute({ name: 'navigate', url: 'https://example.test/' } as any);
      expect(obs.ok).toBe(false);
      expect(obs.error).toContain('https://example.test/login?…');
      const surface = leakSurface([(logger.warn as jest.Mock).mock.calls]);
      expect(surface).not.toContain('PW-SECRET');
    } finally {
      mockDispatch.mockReset();
    }
  });

  it('safeLoadError: the same apostrophe and custom-scheme forms are reduced, bounded to one line', () => {
    expect(safeLoadError("redirect failed for myapp:callback#OAUTH-SECRET")).toBe('redirect failed for (url)');
    expect(safeLoadError("redirect failed for myapp:callback/OAUTH-SECRET")).toBe('redirect failed for (url)');
    expect(safeLoadError("Navigation failed for https://example.test/callback?code=OAUTH'SECRET")).not.toContain('SECRET');
    expect(safeLoadError('Contact alice@example.com for the account identifier')).toBe('Contact alice@example.com for the account identifier');
    expect(safeLoadError('x'.repeat(500))).toHaveLength(80);
    for (const tail of ['HTTP 500', 'ECONNRESET', 'Error 500', 'Timeout 5000ms', 'OAuth Error']) {
      expect(safeLoadError(`Navigation failed for https://example.test/login?next=/home ${tail}`)).toBe(`Navigation failed for https://example.test/login?… ${tail}`);
    }
    expect(safeLoadError('connect ECONNREFUSED 127.0.0.1:3100')).toBe('connect ECONNREFUSED 127.0.0.1:3100');
    expect(reduceErrorText('request to example.com:443 failed')).toBe('request to example.com:443 failed');
    expect(safeLoadError('Navigation failed for www.example.test/login?code=OAUTH-SECRET')).not.toContain('OAUTH-SECRET');
  });
});

describe('eebeef31 — review round 7 (conductor verdict at f3f46fb8): exact outputs', () => {
  it('a scheme-less URL on an internationalised or root-dotted host is reduced whole (blocker 1)', () => {
    for (const bare of [
      'example.xn--p1ai/callback?code=OAUTH-SECRET',
      'example.com./callback?code=OAUTH-SECRET',
      'xn--80ak6aa92e.xn--p1ai/callback?code=OAUTH-SECRET',
    ]) {
      expect(reduceErrorText(`Navigation failed for ${bare}`)).toBe('Navigation failed for (url)');
      expect(safeLoadError(`Navigation failed for ${bare}`)).toBe('Navigation failed for (url)');
    }
  });

  it('an opaque credential after a custom scheme is reduced whole, and with it (blocker 2)', () => {
    for (const opaque of ['myapp:OAUTH-SECRET', 'x:OAUTH-SECRET', 'myapp:Z7kzTJ2uVrMfbLSQF', 'myapp:sk-live-9f8B7Qd2Lm4N']) {
      expect(reduceErrorText(`redirect failed for ${opaque}`)).toBe('redirect failed for (url)');
      expect(safeLoadError(`redirect failed for ${opaque}`)).toBe('redirect failed for (url)');
    }
    expect(reduceErrorText('redirect failed for x:')).toBe('redirect failed for x:');
  });

  it('an opaque custom-scheme value still passes through where it is a label, a port or a version', () => {
    for (const plain of ['Status:READY', 'state:pending', 'port:8080', 'version:1.2.3', 'Error:TIMED-OUT', 'Expected:true']) {
      expect(reduceErrorText(plain)).toBe(plain);
    }
  });

  it('a diagnostic naming an email is left as it was; a userinfo is still withheld (should-fix 1)', () => {
    expect(reduceErrorText('Contact alice@example.com for the account identifier')).toBe('Contact alice@example.com for the account identifier');
    expect(reduceErrorText('Contact alice.smith+test@example.co.uk now')).toBe('Contact alice.smith+test@example.co.uk now');
    expect(reduceErrorText('login as alice:PW-SECRET@example.test failed')).not.toContain('PW-SECRET');
    expect(reduceErrorText('login as OAUTH-SECRET@example.test failed')).not.toContain('OAUTH-SECRET');
  });

  it('the scheme-less and custom-scheme rows reduce to a stated output, not merely without "SECRET" (should-fix 2)', () => {
    const nav = (bare: string) => reduceErrorText(`Navigation failed for ${bare}`);
    expect(nav('www.example.test/login?code=OAUTH-SECRET')).toBe('Navigation failed for (url)');
    expect(nav('127.0.0.1:8080/callback?code=OAUTH-SECRET')).toBe('Navigation failed for (url)');
    expect(nav('localhost/callback?code=OAUTH-SECRET')).toBe('Navigation failed for (url)');
    expect(nav('localhost:3000/callback#token=JWT-SECRET')).toBe('Navigation failed for (url)');
    expect(nav('[::1]/callback?code=OAUTH-SECRET')).toBe('Navigation failed for (url)');
    expect(nav("www.example.test/callback?code=OAUTH'SECRET")).not.toMatch(/OAUTH|SECRET/);
    expect(nav("127.0.0.1:8080/callback?code=OAUTH'SECRET")).not.toMatch(/OAUTH|SECRET/);
    expect(nav("localhost/callback?code=OAUTH'SECRET")).not.toMatch(/OAUTH|SECRET/);
    expect(nav('myapp:callback?code=yO89 xRFN 8pO9 zBEg Iid7 XXZm')).not.toMatch(/yO89|xRFN|8pO9|zBEg|Iid7|XXZm/);
    // RESIDUAL (declared, pre-existing on main): a value the text broke into pieces of which
    // all but the first are letters-only ("SQF Bktp rdn") is taken only while a piece carries
    // a digit; the pieces after that stay. Pinned to the exact output so a change shows.
    expect(nav('https://example.test/callback?code=Z7k zTJ2 uVr MfbL SQF Bktp rdn')).toBe('Navigation failed for https://example.test/callback?… SQF Bktp rdn');
    expect(nav('myapp:callback/reset/Z7k zTJ2 uVr MfbL SQF Bktp rdn')).toBe('Navigation failed for (url) zTJ2 uVr MfbL SQF Bktp rdn');
    expect(nav('https://example.test/cb?code=yO89 xRFN 8pO9 zBEg Iid7 XXZm')).not.toMatch(/yO89|xRFN|8pO9|zBEg|Iid7|XXZm/);
    expect(nav("myapp:callback?code=OAUTH' 9f8B-SECRET-7Q")).not.toMatch(/OAUTH|9f8B|SECRET|7Q/);
    expect(nav('//bob:PW-SECRET@example.test/x?token=JWT-SECRET')).not.toMatch(/bob|PW|JWT/);
    const redir = (cb: string) => reduceErrorText(`redirect failed for ${cb}`);
    expect(redir('myapp:callback?code=OAUTH-SECRET')).toBe('redirect failed for (url)');
    expect(redir('myapp:callback#OAUTH-SECRET')).toBe('redirect failed for (url)');
    expect(redir('myapp:callback/OAUTH-SECRET')).toBe('redirect failed for (url)');
    expect(redir('myapp:/callback/OAUTH-SECRET')).toBe('redirect failed for (url)');
    expect(redir("myapp:callback?code=OAUTH'SECRET")).not.toMatch(/OAUTH|SECRET/);
    expect(redir("myapp:callback#token=JWT'SECRET")).not.toMatch(/JWT|SECRET/);
    expect(redir("myapp:callback/OAUTH'SECRET")).not.toMatch(/OAUTH|SECRET/);
    expect(redir('myapp:callback=foo?code=OAUTH-SECRET')).not.toContain('OAUTH-SECRET');
    expect(redir('myapp:callback=foo#9f8B-SECRET-7Q')).not.toMatch(/9f8B|SECRET/);
  });
});

describe('eebeef31 — review round 9 (conductor verdict at 022b9162): reduced once where the observation enters', () => {
  const OPAQUE = 'myapp:OAUTHSECRETTOKEN';
  const AFTER = 'https://shop.example.test/checkout/review?session=SESS-SECRET-1#tok=TOK-SECRET-2';
  const TAINTED_TABS = [{ index: 0, active: true, title: 'Pay', url: 'https://alice:PW-SECRET@example.test/pay?code=OAUTH-SECRET' }];
  const TAINTED_LINKS = [{ text: 'Pay now', href: 'https://example.test/pay?token=TOK-SECRET-2' }];
  // the model's own tool-call arguments echo the URL it chose to open: what the agent
  // answers is the tool results, the events and the final response
  const toolMessages = () => modelInputs.map((m) => JSON.parse(m).filter((x: any) => x.role === 'tool').map((x: any) => x.content).join('\n'));
  const surfaces = (cap: any, r: any) => leakSurface([toolMessages(), cap.events, r.finalResponse]);

  it('reduceErrorText / safeLoadError: opaque values and the broken tails, with and without a space (blockers 2 and 3)', () => {
    for (const reduce of [reduceErrorText, safeLoadError]) {
      for (const opaque of ['myapp:abcdefghijklmnop', 'myapp:OAUTHSECRETTOKEN', 'myapp:12345678901', 'typeerror:correcthorsebatterystaple']) expect(reduce(opaque)).toBe('(url)');
      for (const broken of ['https://example.test/cb?code=OAUTH" SECRET', 'https://example.test/cb?code=OAUTH"<SECRET>', 'https://example.test/cb?code=OAUTH"SECRET', 'https://example.test/cb?code=OAUTH<SECRET', 'https://example.test/cb?code=OAUTH"AbCdEf12Gh']) {
        expect(reduce(broken)).not.toMatch(/SECRET|AbCdEf12Gh/);
      }
    }
    expect(reduceErrorText('https://example.test/cb?code=OAUTH" SECRET')).toBe('https://example.test/cb?…" (url)');
    expect(reduceErrorText('x https://example.test/cb?code=OAUTH"<SECRET>')).toBe('x https://example.test/cb?…');
  });

  it('error labels, ports, versions and states still pass through (the five examples of 022b9162)', () => {
    for (const kept of ['TypeError:INVALID-STATE', 'DOMException:NETWORK-ERROR', 'Warning:AUTH-FAILED', 'Fatal:CONNECTION-ERROR', 'Error:TIMED-OUT', 'Status:READY', 'state:pending', 'port:8080', 'net::ERR_FAILED']) {
      expect(reduceErrorText(kept)).toBe(kept);
      expect(safeLoadError(kept)).toBe(kept);
    }
  });

  it('a userinfo written with a backslash or an encoded "@" withholds the path, and reducing it again changes nothing (should-fix 5)', () => {
    for (const raw of ['https://example.test\\alice:pw@evil.test/login', 'https://example.test/%40alice:pw@evil.test/login']) {
      const once = safePageLoadUrl(raw);
      expect(once).not.toMatch(/alice|pw/);
      expect(reduceObsUrl(once)).toBe(once);
      expect(reduceErrorText(once)).toBe(once);
    }
    expect(safePageLoadUrl('https://example.test/users/@alice.brown')).toBe('https://example.test/users/@alice.brown');
  });

  it('reduceObsUrl / reduceObsUrls: a non-HTTP page URL, a tab and a link are reduced whole; nothing is not (blocker 2)', () => {
    expect(reduceObsUrl(OPAQUE)).toBe('(url)');
    expect(reduceObsUrl('myapp:callback?code=OAUTH-SECRET')).toBe('(url)');
    expect(reduceObsUrl('about:blank')).toBe('about:blank');
    const reduced: any = reduceObsUrls({ ok: true, url: OPAQUE, tabs: TAINTED_TABS, links: TAINTED_LINKS });
    expect(reduced.url).toBe('(url)');
    expect(reduced.tabs[0].url).toBe('https://example.test/pay?…');
    expect(reduced.links[0].href).toBe('https://example.test/pay?…');
    expect(reduceObsUrls(null)).toBeNull();
  });

  it('the model tool result, the observation frames, the live frame, the tab list and the links carry no raw URL (should-fix 4)', async () => {
    const { driver } = mkDriver({ kind: 'hosted', pages: ['A page. [Pay now]'], takeover: false, credentials: false });
    driver.execute.mockImplementation(async (a: any) => ({
      ok: true, driver: 'hosted', action: a.name, url: AFTER, content: 'A page. [Pay now]',
      ...(a.name === 'get_content' ? { tabs: TAINTED_TABS, links: TAINTED_LINKS } : {}),
    }));
    driver.liveView = jest.fn(async () => ({ screenshotBase64: 'AAAA', mime: 'image/jpeg', url: AFTER, tabs: TAINTED_TABS }));
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'test' });
    script([
      toolTurn('c1', 'navigate', { url: AFTER }),
      toolTurn('c2', 'get_content', { format: 'text' }),
      toolTurn('c3', 'done', { message: 'Done.' }),
    ]);
    const cap = capture();
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: 'chat-1', message: 'pay', maxSteps: 6, deadlineMs: 60000, sendEvent: cap.sendEvent } as any);

    const result = toolResult(modelInputs[2], 'c2');
    expect(result).toContain('url=https://shop.example.test/checkout/review?…');
    expect(result).toContain('— https://example.test/pay?…');
    const frames = cap.events.filter((e) => e.t === 'browser-observation' && e.d?.url);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some((e: any) => e.d.live === true)).toBe(true);
    expect(surfaces(cap, r)).not.toMatch(/SESS-SECRET|TOK-SECRET|PW-SECRET|OAUTH-SECRET/);
  });

  it('the progress label and the CAPTCHA line never print the raw target URL (should-fix 4)', async () => {
    const { driver } = mkDriver({ kind: 'hosted', pages: ['A page.'], takeover: false, credentials: false });
    driver.execute.mockImplementation(async (a: any) => ({ ok: true, driver: 'hosted', action: a.name, url: OPAQUE, content: 'Verify you are human: CAPTCHA' }));
    driver.liveView = jest.fn(async () => null);
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'test' });
    script([
      toolTurn('c1', 'navigate', { url: 'https://example.test/?token=TOK-SECRET-2' }),
      toolTurn('c2', 'get_content', { format: 'text' }),
      toolTurn('c3', 'done', { message: 'Done.' }),
    ]);
    const cap = capture();
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: 'chat-1', message: 'go', maxSteps: 6, deadlineMs: 60000, sendEvent: cap.sendEvent } as any);
    expect(cap.events.some((e: any) => e.t === 'progress' && /Opening https:\/\/example\.test\/\?…/.test(e.d?.message ?? ''))).toBe(true);
    expect(cap.events.some((e: any) => /CAPTCHA/.test(e.d?.message ?? ''))).toBe(true);
    expect(surfaces(cap, r)).not.toContain('TOK-SECRET-2');
    expect(String((logger.warn as jest.Mock).mock.calls)).not.toContain('OAUTHSECRETTOKEN');
  });

  it('credential-flow.ts: a SUCCESSFUL submit returns the reduced URL to the frame, the tool result and the live frame (blocker 1)', async () => {
    const { driver } = mkDriver({ kind: 'hosted', pages: ['Sign in. Email [input#email] Password [input#pw] [button Sign in]'], takeover: true, credentials: true });
    driver.execute.mockImplementation(async (a: any) => {
      if (a.name === 'navigate' || a.name === 'get_content') return { ok: true, driver: 'hosted', action: a.name, url: 'https://login.example.test/signin', content: 'Sign in. Email [input#email] Password [input#pw] [button Sign in]' };
      if (a.name === 'type') return { ok: true, driver: 'hosted', action: 'type', url: 'https://login.example.test/signin' };
      return { ok: true, driver: 'hosted', action: 'click', url: AFTER };
    });
    driver.liveView = jest.fn(async () => ({ screenshotBase64: 'AAAA', mime: 'image/jpeg', url: AFTER }));
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'test' });
    script([
      toolTurn('c1', 'navigate', { url: 'https://login.example.test/signin' }),
      toolTurn('c2', 'request_credentials', { fields: [{ kind: 'email', selector: '#email' }, { kind: 'password', selector: '#pw' }], submit_selector: 'button[type=submit]' }),
      toolTurn('c3', 'done', { message: 'Signed in.' }),
    ]);
    const cap = capture();
    const sendEvent = (t: string, d: any) => {
      cap.sendEvent(t, d);
      if (t === 'browser-observation' && d?.action === 'credential_request') {
        void submitCredentialsHandler({
          user: { id: 'u1' }, params: { runId: d.runId },
          body: { requestId: d.credentialRequest.requestId, token: d.credentialRequest.token, values: { email: TEST_EMAIL, password: TEST_PASSWORD } },
        } as any, mkRes(), (e: any) => { throw e; });
      }
    };
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: 'chat-1', message: 'sign in', maxSteps: 6, deadlineMs: 60000, sendEvent } as any);

    const entered = cap.events.find((e) => e.t === 'browser-observation' && e.d?.action === 'credentials_entered');
    expect(entered?.d.ok).toBe(true);
    expect(entered?.d.url).toBe('https://shop.example.test/checkout/review?…#…');
    expect(toolResult(modelInputs[2], 'c2')).toContain('and the sign-in button was clicked.\nurl=https://shop.example.test/checkout/review?…');
    expect(surfaces(cap, r)).not.toMatch(/SESS-SECRET|TOK-SECRET/);
  });

  it('the stop-at-confirm handoff and the blocked tool result name the page by its reduced URL (should-fix 4, the lastUrl path)', async () => {
    const { driver } = mkDriver({ kind: 'hosted', pages: ['Review. [Place order]'], takeover: false, credentials: false });
    driver.execute.mockImplementation(async (a: any) => ({ ok: true, driver: 'hosted', action: a.name, url: AFTER, content: 'Review. [Place order]' }));
    driver.liveView = jest.fn(async () => ({ screenshotBase64: 'AAAA', mime: 'image/jpeg', url: AFTER }));
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'test' });
    script([
      toolTurn('c1', 'get_content', { format: 'text' }),
      toolTurn('c2', 'click', { selector: 'button:has-text("Place order")' }),
      toolTurn('c3', 'get_content', { format: 'text' }),
      toolTurn('c4', 'click', { selector: 'button:has-text("Place order")' }),
      toolTurn('c5', 'done', { message: 'Done.' }),
    ]);
    const cap = capture();
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: 'chat-1', message: 'order', maxSteps: 8, deadlineMs: 60000, sendEvent: cap.sendEvent } as any);

    expect(r.stageTiming?.stopReason).toBe('confirm_handoff');
    expect(modelInputs.join('\n')).toContain('The browser is parked on https://shop.example.test/checkout/review?…#…');
    expect(surfaces(cap, r)).not.toMatch(/SESS-SECRET|TOK-SECRET/);
  });
});

describe('eebeef31 — review round 10 (conductor verdict at b9bdc94e)', () => {
  it('finding 1: a username-only userinfo is withheld fail closed, with a slash, an encoded "@" or a backslash', () => {
    for (const raw of [
      'https://example.test/%40correcthorsebatterystaple@evil.test/login',
      'https://example.test\\correcthorsebatterystaple@evil.test/login',
      'https://example.test/alice@evil.test/login',
      'https://example.test/x@localhost/login',
      'https://example.test/reset/%40alice@evil.test/login',
      // conductor's ruling: a deep "…@host" segment NOT beginning with "@" is withheld (red at b9bdc94e)
      'https://example.test/reset/alice@evil.test/x',
      'https://example.test//alice@evil.test/login',
      'https://example.test/x@10.0.0.1/login',
    ]) {
      const reduced = reduceObsUrl(raw);
      expect(reduced).not.toMatch(/correcthorse|alice|evil\.test|localhost|10\.0\.0\.1|x@/);
      expect(reduced).not.toContain('login');
      expect(reduced).not.toContain('reset');
      expect(reduced).not.toContain('/x');
      expect(reduceObsUrl(reduced)).toBe(reduced);
    }
    // what follows a withheld path never reaches a surface through the link and tab URLs either
    const obs = reduceObsUrls({ url: 'https://example.test/%40correcthorsebatterystaple@evil.test/login', links: [{ text: 't', href: 'https://example.test/%40correcthorsebatterystaple@evil.test/login?x=1' }] });
    expect(JSON.stringify(obs)).not.toMatch(/correcthorse|evil\.test|x=1/);
  });

  it('finding 3: a path already carrying the harness marker reduces to itself', () => {
    for (const raw of ['https://example.test/%40OAUTHSECRETTOKEN@evil.test/login', 'https://example.test/reset/OAUTHSECRETTOKEN-7Q/step']) {
      const once = reduceObsUrl(raw);
      expect(once).not.toMatch(/OAUTHSECRETTOKEN/);
      expect(reduceObsUrl(once)).toBe(once);
    }
    expect(reduceObsUrl('https://example.test/a/[redacted]/login')).toBe('https://example.test/a/[redacted]/login');
  });

  it('finding 4: an ordinary quoted driver message keeps its words; a credential broken at a quote is still withheld', () => {
    const plain = 'page.goto: navigating to "https://example.test/docs", waiting until "domcontentloaded"';
    expect(reduceErrorText(plain)).toBe(plain);
    expect(safeLoadError(plain)).toBe(plain.slice(0, 80));
    // review round 13 (main product line): the quoted address's closing quote and the driver's words are
    // the message's own — the query is collapsed and nothing after it is swallowed
    expect(reduceErrorText('page.goto: navigating to "https://example.test/docs?id=123", waiting until "domcontentloaded"')).toBe('page.goto: navigating to "https://example.test/docs?…", waiting until "domcontentloaded"');
    for (const broken of [
      'page.goto: navigating to "https://example.test/login?code=OAUTH"SECRET", waiting until "domcontentloaded"',
      'page.goto: navigating to "https://example.test/login?code=OAUTH" SECRET", waiting until "domcontentloaded"',
    ]) {
      // HIGH finding at 3beac5f8: a listed word as the PREFIX of the next word must not end the address
    for (const tail of ['waiting-SECRETTOKEN123', 'then_SECRETTOKEN123', 'error9SECRETTOKEN123', 'and.SECRETTOKEN123']) {
      const leaked = reduceErrorText(`page.goto: navigating to "https://example.test/login?code=OAUTH", ${tail} until "domcontentloaded"`);
      expect(leaked).not.toMatch(/SECRET|OAUTH/);
    }
    const reduced = reduceErrorText(broken);
      expect(reduced).not.toMatch(/SECRET|OAUTH/);
      // the word right after the broken credential is swallowed with it (as at b9bdc94e); the rest of the message stays
      expect(reduced).toContain('until "domcontentloaded"');
    }
  });

  it('finding 2: a listed link keeps a navigable reference while every printed form stays reduced', () => {
    __clearLinkRefs();
    const scope = 'run:u1:r1';
    const printed = reduceObsUrls({ url: 'https://a.test/x', links: [{ text: 'Docs', href: 'https://a.test/docs?id=123&sig=SIG-SECRET-1#top' }] });
    expect(JSON.stringify(printed)).not.toMatch(/id=123|SIG-SECRET|top/);
    const forModel = reduceObsUrls(withLinkRefs({ url: 'https://a.test/x', links: [{ text: 'Docs', href: 'https://a.test/docs?id=123&sig=SIG-SECRET-1#top' }] }, scope));
    const nav = (forModel.links as Array<{ nav?: string }>)[0].nav as string;
    expect(nav).toMatch(/^link:[0-9a-f]{32}$/);
    expect(JSON.stringify(forModel)).not.toMatch(/id=123|SIG-SECRET/);
    expect(resolveLinkRef(nav, scope)).toBe('https://a.test/docs?id=123&sig=SIG-SECRET-1#top');
    expect(resolveLinkRef('https://a.test/docs', scope)).toBe('');
    expect(resolveLinkRef('link:999999999', scope)).toBe('');
    expect(withLinkRefs(null, scope)).toBeNull();
  });

});

describe('eebeef31 — review round 11 (conductor verdict at ee29db84)', () => {
  const ITEM_1 = [
    'https://example.test/%40alice%40evil.test',
    'https://example.test/alice@evil.test./x',
    'https://example.test/alice@[::1]/x',
    'https://example.test/@evil.test/login',
    'https://example.test/@a@evil.test/x',
  ];

  it('finding 1: every URL of item 1 is withheld through reduceObsUrl and reduceErrorText (blocker 1)', () => {
    for (const url of ITEM_1) {
      expect(reduceObsUrl(url)).toBe('https://example.test/redacted');
      const err = reduceErrorText(`page.goto: navigating to "${url}", waiting until "domcontentloaded"`);
      expect(err).toBe('page.goto: navigating to "https://example.test/redacted", waiting until "domcontentloaded"');
    }
    // the conductor's ruling of round 10 still holds
    expect(reduceObsUrl('https://example.test/reset/alice@evil.test/x')).toBe('https://example.test/redacted');
    expect(reduceObsUrl('https://example.test/users/@alice.brown')).toBe('https://example.test/users/@alice.brown');
  });

  it('review round 12: a port after the host does not defeat the userinfo-only rule (blocker at c051d979)', () => {
    // the conductor's reproduction at c051d979: reduceObsUrl gave
    // "https://example.test/s3cr3t@::1:8080/private?…" and the error text kept the userinfo
    const PORTED = [
      'https://example.test/s3cr3t@[::1]:8080/private?code=OAUTH-SECRET',
      'https://example.test/s3cr3t@[2001:db8::1]:443/login?token=OAUTH-SECRET',
      'https://example.test/alice@evil.test.:8080/private?code=OAUTH-SECRET',
      'https://example.test/alice@localhost:3000/private?code=OAUTH-SECRET',
      // an encoded "@" with an encoded bracket reads as a broken tail: the path is withheld
      // whole rather than the page ("[redacted]?…"), which is the fail-closed form of round 9
      'https://example.test/s3cr3t%40%5B::1%5D:8080/private?code=OAUTH-SECRET',
    ];
    for (const url of PORTED) {
      expect(reduceObsUrl(url)).toBe(url.includes('%40') ? 'https://example.test/[redacted]?…' : 'https://example.test/redacted');
      expect(reduceObsUrl(url)).not.toMatch(/s3cr3t|alice@|OAUTH-SECRET|::1/);
      // in a text the URL reduces to the withheld form and the driver's words stay whole
      // (the query-tail residual is repaired, review round 13)
      const err = reduceErrorText(`page.goto: navigating to "${url}", waiting until "domcontentloaded"`);
      expect(err).toBe('page.goto: navigating to "https://example.test/redacted' + (url.includes('%40') ? '?…' : '') + '", waiting until "domcontentloaded"');
      expect(err).not.toMatch(/s3cr3t|alice@|OAUTH-SECRET|::1/);
      const load = safeLoadError(`Error: page.goto: net::ERR_CONNECTION_REFUSED at ${url}\n    at navigate (node:internal)`);
      // the one-line fault line: exact for the conductor's reproduction; for the others the
      // 80-character bound cuts the tail differently, so the start and "no secret" are pinned
      expect(load).toMatch(/^Error: page\.goto: net::ERR_CONNECTION_REFUSED at https:\/\/example\.test\/redacted/);
      expect(load).not.toMatch(/s3cr3t|alice@|OAUTH-SECRET|::1/);
    }
    expect(safeLoadError('Error: page.goto: net::ERR_CONNECTION_REFUSED at https://example.test/s3cr3t@[::1]:8080/private?code=OAUTH-SECRET\n    at navigate (node:internal)'))
      .toBe('Error: page.goto: net::ERR_CONNECTION_REFUSED at https://example.test/redacted a');
  });

  it('finding 2: a reference is random and resolvable only by the run scope that made it (blocker 2)', () => {
    __clearLinkRefs();
    const mine = withLinkRefs({ links: [{ text: 'a', href: 'https://a.test/p?sig=SIG-SECRET-1' }, { text: 'b', href: 'https://a.test/p?sig=SIG-SECRET-2' }] }, 'run:u1:r1').links as Array<{ nav?: string }>;
    const theirs = withLinkRefs({ links: [{ text: 'c', href: 'https://a.test/p?sig=SIG-SECRET-3' }] }, 'run:u2:r2').links as Array<{ nav?: string }>;
    expect(mine[0].nav).toMatch(/^link:[0-9a-f]{32}$/);
    expect(mine[0].nav).not.toBe(mine[1].nav);
    expect(resolveLinkRef(mine[0].nav, 'run:u1:r1')).toBe('https://a.test/p?sig=SIG-SECRET-1');
    // another user's run naming the reference, guessing a neighbour, or naming it with no scope
    expect(resolveLinkRef(mine[0].nav, 'run:u2:r2')).toBe('');
    expect(resolveLinkRef(theirs[0].nav, 'run:u1:r1')).toBe('');
    expect(resolveLinkRef(mine[0].nav)).toBe('');
    expect(resolveLinkRef(mine[0].nav, null)).toBe('');
    expect(resolveLinkRef(`link:${'0'.repeat(32)}`, 'run:u1:r1')).toBe('');
    // without a scope no reference is made at all
    expect(withLinkRefs({ links: [{ text: 'c', href: 'https://a.test/p' }] }).links?.[0]).not.toHaveProperty('nav');
  });

  it('finding 3: a reference the hosted client made is kept, never re-made from the reduced href (blocker 3)', () => {
    __clearLinkRefs();
    const scope = 'run:u1:r1';
    const SIGNED = 'https://a.test/p?id=1&sig=SIG-SECRET-2#f';
    // the hosted client's order: reference from the RAW href, then reduce
    const fromService: any = reduceObsUrls(withLinkRefs({ ok: true, links: [{ text: 't', href: SIGNED }] }, scope));
    expect(fromService.links?.[0].href).not.toContain('SIG-SECRET-2');
    // the loop's line: the same observation through the same call again
    const again: any = reduceObsUrls(withLinkRefs(fromService, scope));
    expect(again.links?.[0].nav).toBe(fromService.links?.[0].nav);
    expect(resolveLinkRef(again.links?.[0].nav, scope)).toBe(SIGNED);
  });

  it.each(['2xx', 'non-2xx'])('finding 3, end to end through the real hosted client, driver and loop (%s): the link reference opens the whole signed address and no surface prints it', async (mode) => {
    process.env.BROWSER_SERVICE_ENABLED = '1';
    process.env.BROWSER_SERVICE_SECRET = 'unit-test-secret-r11';
    try {
      const SIGNED = 'https://shop.example.test/checkout?id=123&sig=SIG-SECRET-9#top';
      const posted: any[] = [];
      mockHttp.post.mockReset();
      mockHttp.get.mockReset();
      mockHttp.get.mockResolvedValue({ status: 200, data: { ok: true } });
      mockHttp.post.mockImplementation(async (_path: string, body: any) => {
        posted.push(body);
        if (body.action.name !== 'get_content') return { status: 200, data: { ok: true, action: body.action.name, url: 'https://shop.example.test/checkout', content: 'A page.' } };
        const data = {
          ok: mode === '2xx', action: 'get_content', url: 'https://shop.example.test/checkout', content: 'A page.',
          links: [{ text: 'Open', href: SIGNED }],
          ...(mode === '2xx' ? {} : { errorCode: 'page_failed', error: 'page failed to render' }),
        };
        if (mode === '2xx') return { status: 200, data };
        throw Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data } });
      });
      (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver: new HostedBrowserDriver('r11-session'), kind: 'hosted', reason: 'test' });
      let navigated = '';
      modelInputs = [];
      (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
        modelInputs.push(JSON.stringify(opts.messages));
        if (modelInputs.length === 1) return toolTurn('c1', 'get_content', { format: 'text' });
        if (modelInputs.length === 2) {
          // the model does exactly what the prompt says: navigate to the listed link's nav value
          navigated = /\(navigate: (link:[0-9a-f]{32})\)/.exec(modelInputs[1])?.[1] ?? '';
          return toolTurn('c2', 'navigate', { url: navigated });
        }
        return toolTurn('c3', 'done', { message: 'Done.' });
      });
      const cap = capture();
      const r: any = await runBrowserAgentSession({ userId: 'u1', chatId: 'chat-r11', sessionKey: 'r11-session', message: 'open the link', maxSteps: 6, deadlineMs: 60000, sendEvent: cap.sendEvent } as any);

      expect(posted.length).toBeGreaterThan(0);
      expect(navigated).toMatch(/^link:[0-9a-f]{32}$/);
      // the second action the driver sent the service carries the WHOLE address
      const nav = posted.find((b) => b.action.name === 'navigate');
      expect(nav?.action.url).toBe(SIGNED);
      // and nothing the model or a viewer saw carries it
      expect(modelInputs[1]).toContain('(navigate: ' + navigated + ')');
      expect(modelInputs[1]).not.toMatch(/id=123|SIG-SECRET-9|#top/);
      expect(modelInputs[2]).not.toMatch(/id=123|SIG-SECRET-9/);
      expect(leakSurface([modelInputs, cap.events, r.finalResponse])).not.toMatch(/SIG-SECRET-9|id=123/);
    } finally {
      delete process.env.BROWSER_SERVICE_ENABLED;
      delete process.env.BROWSER_SERVICE_SECRET;
    }
  });
});

describe('eebeef31 — review round 13 (independent review at b5d463da)', () => {
  const ENCODED = 'https://example.test/s3cr3t@[::1]%3A8080/private?code=OAUTH-SECRET';
  const MESSAGE = (url: string) => `page.goto: navigating to "${url}", waiting until "domcontentloaded"`;

  it('finding 1 (BLOCKING): an encoded port separator after the host does not defeat the userinfo-only rule', () => {
    for (const url of [ENCODED, ENCODED.replace('%3A', '%3a'), 'https://example.test/alice@evil.test%3A443/login?token=OAUTH-SECRET', 'https://example.test/s3cr3t%40%5B::1%5D%3A8080/private?code=OAUTH-SECRET']) {
      expect(reduceObsUrl(url)).not.toMatch(/s3cr3t|alice@|OAUTH-SECRET|::1|%3A8080/i);
      expect(reduceObsUrl(url)).toMatch(/^https:\/\/example\.test\/(redacted|\[redacted\]\?…)$/);
      const err = reduceErrorText(MESSAGE(url));
      expect(err).not.toMatch(/s3cr3t|alice@|OAUTH-SECRET|::1|%3A8080/i);
      expect(err).toMatch(/waiting until "domcontentloaded"$/);
      const load = safeLoadError(`net::ERR_CONNECTION_REFUSED at ${url}`);
      expect(load).not.toMatch(/s3cr3t|alice@|OAUTH-SECRET|::1|%3A8080/i);
    }
    // exact outputs for the review's reproduction
    expect(reduceObsUrl(ENCODED)).toBe('https://example.test/redacted');
    expect(reduceErrorText(MESSAGE(ENCODED))).toBe('page.goto: navigating to "https://example.test/redacted", waiting until "domcontentloaded"');
    expect(safeLoadError(MESSAGE(ENCODED))).toBe('page.goto: navigating to "https://example.test/redacted", waiting until "domcont');
  });

  it('finding 2: an ordinary quoted address with a query keeps the closing quote and the words after it', () => {
    expect(reduceErrorText(MESSAGE('https://example.test/docs?id=123'))).toBe('page.goto: navigating to "https://example.test/docs?…", waiting until "domcontentloaded"');
    expect(reduceErrorText('load https://example.test/docs?id=123 then stop')).toBe('load https://example.test/docs?… then stop');
    // a credential the text broke at a quote is still withheld, with its second half
    for (const broken of [
      'page.goto: navigating to "https://example.test/login?code=OAUTH"SECRET", waiting until "domcontentloaded"',
      'page.goto: navigating to "https://example.test/login?code=OAUTH" SECRET", waiting until "domcontentloaded"',
      `page.goto: navigating to "https://example.test/login?code=${'OAUTH'}", ${'AbCdEf12' + 'GhIj'}", waiting until "domcontentloaded"`,
    ]) {
      expect(reduceErrorText(broken)).not.toMatch(/OAUTH|SECRET|AbCdEf12GhIj/);
    }
    // only a known driver word after the quote ends an ordinary address: a second half that
    // begins with lower-case letters, with or without a digit or an upper-case letter later,
    // is swallowed with the credential (independent review at ce542a8a)
    for (const tail of ['abCdEf12GhIj', 'ab1CdEf12GhIj', 'opensesame', 'oauth-secret', 'waiting123', 'waitin9']) {
      const reduced = reduceErrorText(`page.goto: navigating to "https://example.test/login?code=OAUTH", ${tail}"`);
      expect(reduced).toBe('page.goto: navigating to "https://example.test/login?… (url)"');
      expect(reduced).not.toMatch(/OAUTH/);
      expect(safeLoadError(`x "https://example.test/login?code=OAUTH", ${tail}`)).toBe('x "https://example.test/login?… (url)');
    }
    // the message's own words after an ordinary address, each one exact
    expect(reduceErrorText('navigating to "https://example.test/docs?id=1", then stop')).toBe('navigating to "https://example.test/docs?…", then stop');
    expect(reduceErrorText('navigating to "https://example.test/docs?id=1"; retry now')).toBe('navigating to "https://example.test/docs?…"; retry now');
  });

  it('finding 3: a reduced handle URL is the page\'s own and is not withheld as a residual', () => {
    expect(reduceObsUrl('https://example.test/users/@alice.brown')).toBe('https://example.test/users/@alice.brown');
    expect(reduceErrorText('see https://example.test/users/@alice.brown now')).toBe('see https://example.test/users/@alice.brown now');
    expect(reduceErrorText('page.goto: navigating to "https://example.test/users/@alice.brown", waiting until "domcontentloaded"')).toBe('page.goto: navigating to "https://example.test/users/@alice.brown", waiting until "domcontentloaded"');
    expect(safeLoadError('at https://example.test/users/@alice.brown')).toBe('at https://example.test/users/@alice.brown');
    // a userinfo-shaped remainder is still withheld
    for (const leak of ['reset/alice@evil.test/x', 's3cr3t@example.test', 'alice:pw@example.test']) {
      expect(reduceErrorText(`see https://example.test/${leak} now`)).not.toMatch(/alice|s3cr3t|evil\.test/);
    }
    expect(reduceErrorText('contact alice:pw@example.test')).not.toContain('alice:pw');
  });
});
