/**
 * Replay pin — tickets e68d9710 (google:mail_sent) / 146026d6 (google:mail_inbox):
 * `proactive: read failed (google:mail_inbox): gmail list: …`.
 *
 * Both tickets are log-signal tickets whose acceptanceMetric is
 * `app_error_log_count <= 2/24h` with messagePattern
 * "proactive: read failed (google:mail_inbox): gmail list" and
 * excludeLogClass:'external' — i.e. the subtractive gate only drops rows TAGGED
 * external. The proactive mail reader emits one warn per scan pass (3/day) for a
 * STANDING Google OAuth "Insufficient Permission" rejection on ONE connected
 * account; the row was untagged (counted as an internal fault) and unlatched
 * (re-counted every pass).
 *
 * Fix (proactive-read-warn.ts, latched external-warning pattern): an auth-class Google read
 * failure is emitted via logExternal (object form, logClass:'external') and
 * latched to <= 1 row per (label, account) per 24 h, fleet-wide, over the shared
 * spawn-claim-store seam. The emitted message text is byte-identical to the
 * pre-fix warn so the sweep fingerprint and the acceptanceMetric pattern keep
 * matching.
 */

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() };
jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: mockLogger }));

const mockPrisma: any = {
  googleOAuthToken: { findMany: jest.fn() },
  microsoftOAuthToken: { findUnique: jest.fn() },
};
jest.mock('../../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockHasGoogleConnected = jest.fn();
jest.mock('../../google/token-manager', () => ({
  __esModule: true,
  hasGoogleConnected: (...a: unknown[]) => mockHasGoogleConnected(...a),
}));
const mockGetMicrosoftConnection = jest.fn();
jest.mock('../../microsoft/token-manager', () => ({
  __esModule: true,
  getMicrosoftConnection: (...a: unknown[]) => mockGetMicrosoftConnection(...a),
}));
jest.mock('../../microsoft/microsoft-config', () => ({ __esModule: true, microsoftGraphConfigured: () => false }));

const mockGoogleMcp = {
  getGmailMessages: jest.fn(),
  listGoogleAccountKeys: jest.fn(),
};
jest.mock('../../google/google-mcp', () => ({ __esModule: true, ...mockGoogleMcp }));

import { defaultScanReaders, gatherScanItems, gmailFailureAccounts, gmailFailureDetail, type ReadWindow } from './proactive-sources';
import { connectorTransportError, INTEGRATION_SERVICES } from '../../integrations/integration-error';
import {
  __resetProactiveReadWarnLatchForTests,
  isGoogleAuthReadFailure,
  proactiveAuthReadLatchKeys,
  warnProactiveAuthReadOnce,
} from './proactive-read-warn';
import {
  createMemorySpawnClaimStore,
  registerSpawnClaimStore,
  resetSpawnClaimStoreForTests,
} from '../../platform/spawn-claim-store';

const ORIG_SMTP_USER = process.env.DIGBY_SMTP_USER;
const ORIG_SMTP_FROM = process.env.DIGBY_SMTP_FROM;
const ORIG_IMAP_USER = process.env.DIGBY_IMAP_USER;

const WINDOW: ReadWindow = {
  inboxSince: new Date('2026-12-22T00:00:00Z'),
  sentSince: new Date('2026-12-01T00:00:00Z'),
  eventsFrom: new Date('2026-12-22T00:00:00Z'),
  eventsTo: new Date('2026-12-24T00:00:00Z'),
  docsSince: new Date('2026-12-01T00:00:00Z'),
  ownerAddresses: ['owner@example.test'],
};

const PLAN = { providers: { mail: ['google' as const], calendar: [], documents: [] }, window: WINDOW };

/** The exact auth-class IntegrationApiError line the Google connector surfaces (integration-error.ts kind 'auth'). */
const AUTH_TEXT =
  'Google gmail list messages call was rejected by Google (Insufficient Permission) — the Google connection needs re-authorizing: Account → Integrations → Google → reconnect that account (or "Update permissions").';

/**
 * The PLATFORM-SIDE gateway line a connector transport 401 renders
 * (integration-error.ts connectorTransportError): it quotes the CONNECTOR's own
 * HTTP 401 and says "a platform-side outage, not the user's Google connection
 * (reconnecting will not help)" — it must NEVER be read as the user's credential
 * state (the shared AUTH_RE would match its `HTTP 401`).
 */
const GATEWAY_401_TEXT = connectorTransportError(
  INTEGRATION_SERVICES.google,
  'gmail list messages call',
  { response: { status: 401 } },
).message;

/** One account's section in a multi-account fan-out failure answer (google-mcp failureSections shape). */
const multiAccountAnswer = (accounts: string[]): string =>
  `Google MCP gmail_list_messages failed:\n` +
  accounts.map((a) => `[accounts abcdef0123456789]\n--- ${a} ---\n${AUTH_TEXT}`).join('\n\n');

const warnedLines = () => mockLogger.warn.mock.calls.map((c) => String(c[0]));
/** The object-form logExternal rows, i.e. logger.log({ level, message, ..., logClass: 'external' }). */
const externalRows = () =>
  mockLogger.log.mock.calls.map((c) => c[0] as { level?: string; message?: string; logClass?: string });
const externalLines = () => externalRows().map((r) => String(r.message));

beforeEach(() => {
  jest.clearAllMocks();
  resetSpawnClaimStoreForTests();
  __resetProactiveReadWarnLatchForTests();
  process.env.DIGBY_SMTP_USER = 'system-bot@example.test';
  delete process.env.DIGBY_SMTP_FROM;
  delete process.env.DIGBY_IMAP_USER;
  mockHasGoogleConnected.mockResolvedValue(true);
  mockGetMicrosoftConnection.mockResolvedValue(null);
  mockGoogleMcp.listGoogleAccountKeys.mockResolvedValue([
    'personal', 'owner@example.test', 'personal (owner@example.test)',
  ]);
});

afterAll(() => {
  resetSpawnClaimStoreForTests();
  if (ORIG_SMTP_USER === undefined) delete process.env.DIGBY_SMTP_USER;
  else process.env.DIGBY_SMTP_USER = ORIG_SMTP_USER;
  if (ORIG_SMTP_FROM === undefined) delete process.env.DIGBY_SMTP_FROM;
  else process.env.DIGBY_SMTP_FROM = ORIG_SMTP_FROM;
  if (ORIG_IMAP_USER === undefined) delete process.env.DIGBY_IMAP_USER;
  else process.env.DIGBY_IMAP_USER = ORIG_IMAP_USER;
});

describe('e68d9710 / 146026d6 — Google auth-class proactive read failures are emitted external and latched', () => {
  it('isGoogleAuthReadFailure: only google:* labels with an auth-class detail (shared classifier, not a local regex)', () => {
    expect(isGoogleAuthReadFailure('google:mail_inbox', `gmail list: ${AUTH_TEXT}`)).toBe(true);
    expect(isGoogleAuthReadFailure('google:mail_inbox', 'gmail list: Google MCP gmail_list_messages timed out')).toBe(false);
    expect(isGoogleAuthReadFailure('google:mail_inbox', 'gmail list: 429 quota exceeded')).toBe(false);
    expect(isGoogleAuthReadFailure('microsoft:mail_inbox', AUTH_TEXT)).toBe(false);
  });

  it('platform-side gateway/not_configured/MCP-error lines are NOT auth-class, even when they quote HTTP 401', () => {
    // The gateway line quotes the CONNECTOR's own 401 (`HTTP 401 — the connector
    // refused Digby's service key`) — AUTH_RE would match `HTTP 401`; it is a
    // Digby-side outage and must stay on the untagged internal-fault path.
    expect(GATEWAY_401_TEXT).toContain('HTTP 401');
    expect(GATEWAY_401_TEXT).toContain('platform-side outage');
    expect(isGoogleAuthReadFailure('google:mail_inbox', `gmail list: ${GATEWAY_401_TEXT}`)).toBe(false);
    expect(isGoogleAuthReadFailure(
      'google:mail_inbox',
      'gmail list: Google gmail list messages call is unavailable: Google is not configured on this Digby instance — an admin must set it up; reconnecting will not help.',
    )).toBe(false);
    expect(isGoogleAuthReadFailure(
      'google:mail_inbox',
      'gmail list: Google gmail list messages call failed (MCP error: Unauthorized).',
    )).toBe(false);
  });

  it('gateway 401 read failure emits the bare untagged logger.warn and is NOT latched (a real Digby-side outage must keep counting)', async () => {
    registerSpawnClaimStore(createMemorySpawnClaimStore());
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([{ email: 'owner@example.test', label: 'Personal' }]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue(GATEWAY_401_TEXT);

    await gatherScanItems('u1', PLAN);
    expect(mockLogger.log).not.toHaveBeenCalled(); // never logExternal
    expect(warnedLines().sort()).toEqual([
      `proactive: read failed (google:mail_inbox): gmail list: ${gmailFailureDetail(GATEWAY_401_TEXT)}`,
      `proactive: read failed (google:mail_sent): gmail list: ${gmailFailureDetail(GATEWAY_401_TEXT)}`,
    ].sort());

    // Not latched: the next pass still reports the platform-side outage.
    jest.clearAllMocks();
    await gatherScanItems('u1', PLAN);
    expect(warnedLines()).toHaveLength(2);
    expect(mockLogger.log).not.toHaveBeenCalled();
  });

  it('gmailFailureAccounts: extracts fan-out section labels, dedupes, ignores inline dividers, empty when single-account', () => {
    expect(gmailFailureAccounts(multiAccountAnswer(['Personal (owner@example.test)']))).toEqual(['Personal (owner@example.test)']);
    expect(gmailFailureAccounts(multiAccountAnswer(['Personal (owner@example.test)', 'Work (owner@work.test)'])))
      .toEqual(['Personal (owner@example.test)', 'Work (owner@work.test)']);
    expect(gmailFailureAccounts('Google MCP gmail_list_messages timed out')).toEqual([]);
    expect(gmailFailureAccounts('error says --- not-a-header --- in passing')).toEqual([]);
  });

  it('proactiveAuthReadLatchKeys: one key per (label, account); ONE account-unknown key when no account is known', () => {
    expect(proactiveAuthReadLatchKeys('google:mail_inbox', ['Personal', 'Work', 'Personal']))
      .toEqual(['google:mail_inbox:Personal', 'google:mail_inbox:Work']);
    expect(proactiveAuthReadLatchKeys('google:mail_inbox', [])).toEqual(['google:mail_inbox:account-unknown']);
  });

  it('auth-class Google failure → logExternal OBJECT form (logClass external), byte-identical line, NO untagged logger.warn', async () => {
    // Non-system rows only → no allowedLabels filter → the plain fan-out branch.
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([{ email: 'owner@example.test', label: 'Personal' }]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue(AUTH_TEXT);

    const out = await gatherScanItems('u1', PLAN);
    expect(out.errors).toEqual(['google:mail_inbox', 'google:mail_sent']);

    const expectedInbox = `proactive: read failed (google:mail_inbox): gmail list: ${gmailFailureDetail(AUTH_TEXT)}`;
    const expectedSent = `proactive: read failed (google:mail_sent): gmail list: ${gmailFailureDetail(AUTH_TEXT)}`;
    // The pre-fix fingerprint prefix / acceptanceMetric messagePattern stays a substring.
    expect(expectedInbox).toContain('proactive: read failed (google:mail_inbox): gmail list: Google gmail list messages call was rejected by Google (Insufficient Permission)');

    expect(externalLines().sort()).toEqual([expectedInbox, expectedSent].sort());
    for (const row of externalRows()) {
      expect(row.level).toBe('warn');
      expect(row.logClass).toBe('external');
    }
    expect(warnedLines()).toEqual([]); // the untagged internal-fault path was NOT used
  });

  it('non-auth failure (timeout, 429 quota) keeps the bare logger.warn(line) — no external tag, no latch', async () => {
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([{ email: 'owner@example.test', label: 'Personal' }]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue('Google MCP gmail_list_messages timed out');

    await gatherScanItems('u1', PLAN);
    expect(warnedLines().sort()).toEqual([
      'proactive: read failed (google:mail_inbox): gmail list: Google MCP gmail_list_messages timed out',
      'proactive: read failed (google:mail_sent): gmail list: Google MCP gmail_list_messages timed out',
    ]);
    expect(mockLogger.log).not.toHaveBeenCalled();

    // No latch on the non-auth path: a second pass warns again.
    jest.clearAllMocks();
    mockGoogleMcp.getGmailMessages.mockResolvedValue('Google MCP gmail_list_messages failed: 429 quota exceeded');
    await gatherScanItems('u1', PLAN);
    expect(warnedLines()).toHaveLength(2);
    expect(warnedLines().every((l) => l.includes('429 quota exceeded'))).toBe(true);
    expect(mockLogger.log).not.toHaveBeenCalled();
  });

  it('multi-account fan-out: claim per account, line emitted at most ONCE per pass; a DIFFERENT account still announces', async () => {
    registerSpawnClaimStore(createMemorySpawnClaimStore());
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([{ email: 'owner@example.test', label: 'Personal' }]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue(multiAccountAnswer([
      'Personal (owner@example.test)', 'Work (owner@work.test)',
    ]));

    // Pass 1: inbox + sent each emit ONE line (two accounts in the line, still one row).
    await gatherScanItems('u1', PLAN);
    expect(externalLines().sort()).toEqual([
      `proactive: read failed (google:mail_inbox): gmail list: ${gmailFailureDetail(multiAccountAnswer(['Personal (owner@example.test)', 'Work (owner@work.test)']))}`,
      `proactive: read failed (google:mail_sent): gmail list: ${gmailFailureDetail(multiAccountAnswer(['Personal (owner@example.test)', 'Work (owner@work.test)']))}`,
    ]);
    expect(warnedLines()).toEqual([]);

    // Pass 2 (same accounts, < 24 h): both absolute keys are latched → nothing emitted.
    jest.clearAllMocks();
    await gatherScanItems('u1', PLAN);
    expect(externalLines()).toEqual([]);
    expect(warnedLines()).toEqual([]);

    // Pass 3: a NEW failing account announces under its own key — the line is heard again.
    // (The 200-char detail bound truncates the second section out of the ROW text; the new
    // account's latch key is what re-opens the gate — the line text stays the pre-fix one.)
    jest.clearAllMocks();
    const secondPassAnswer = multiAccountAnswer(['Personal (owner@example.test)', 'New (owner@new.test)']);
    mockGoogleMcp.getGmailMessages.mockResolvedValue(secondPassAnswer);
    await gatherScanItems('u1', PLAN);
    expect(externalLines().sort()).toEqual([
      `proactive: read failed (google:mail_inbox): gmail list: ${gmailFailureDetail(secondPassAnswer)}`,
      `proactive: read failed (google:mail_sent): gmail list: ${gmailFailureDetail(secondPassAnswer)}`,
    ]);
  });

  it('allowedLabels branch (system-mailbox mix): account-tagged `gmail list: <Label>: <detail>` gets external tag + per-account latch', async () => {
    registerSpawnClaimStore(createMemorySpawnClaimStore());
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([
      { email: 'owner@example.test', label: 'Personal' },
      { email: 'system-bot@example.test', label: 'SystemBot' },
    ]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue(AUTH_TEXT);

    await gatherScanItems('u1', PLAN);
    const expectedDetail = `Personal: ${gmailFailureDetail(AUTH_TEXT)}`;
    expect(externalLines().sort()).toEqual([
      `proactive: read failed (google:mail_inbox): gmail list: ${expectedDetail}`,
      `proactive: read failed (google:mail_sent): gmail list: ${expectedDetail}`,
    ]);
    expect(externalLines().every((l) => l.includes('gmail list: Personal: Google gmail list messages call was rejected by Google (Insufficient Permission)'))).toBe(true);
    for (const row of externalRows()) expect(row.logClass).toBe('external');
    expect(warnedLines()).toEqual([]);

    // Latched per account: a second pass within 24 h emits nothing.
    jest.clearAllMocks();
    await gatherScanItems('u1', PLAN);
    expect(externalLines()).toEqual([]);
    expect(warnedLines()).toEqual([]);
  });

  it('no-account single fan-out detail (no `--- label ---` headers) still classifies and latches per label', async () => {
    registerSpawnClaimStore(createMemorySpawnClaimStore());
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([{ email: 'owner@example.test', label: 'Personal' }]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue(AUTH_TEXT);

    await gatherScanItems('u1', PLAN);
    expect(externalLines()).toHaveLength(2);
    expect(warnedLines()).toEqual([]);

    // Pass 2: the `${label}:account-unknown` key is latched → silence.
    jest.clearAllMocks();
    await gatherScanItems('u1', PLAN);
    expect(externalLines()).toEqual([]);
    expect(warnedLines()).toEqual([]);
  });

  it('ReadFailed carries the failing account labels (allowedLabels leg / fan-out headers)', async () => {
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([
      { email: 'owner@example.test', label: 'Personal' },
      { email: 'system-bot@example.test', label: 'SystemBot' },
    ]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue(AUTH_TEXT);
    await expect(defaultScanReaders.mail('u1', 'google', 'inbox', WINDOW, 20)).rejects.toMatchObject({
      message: expect.stringMatching(/^gmail list: Personal: /),
      accounts: ['Personal'],
    });

    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([{ email: 'owner@example.test', label: 'Personal' }]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue(multiAccountAnswer(['Personal (owner@example.test)']));
    await expect(defaultScanReaders.mail('u1', 'google', 'inbox', WINDOW, 20)).rejects.toMatchObject({
      accounts: ['Personal (owner@example.test)'],
    });
  });

  it('latch unit: claims digby:proactive:auth-read-warn:<label>:<account> NX at 24h; lost claim emits nothing; store error/timeout fails open once', async () => {
    const calls: Array<{ key: string; ttlSec: number }> = [];
    const store = createMemorySpawnClaimStore();
    registerSpawnClaimStore({
      ...store,
      claim: async (key, value, ttlSec) => { calls.push({ key, ttlSec }); return store.claim(key, value, ttlSec); },
    });
    const line = 'proactive: read failed (google:mail_inbox): gmail list: auth';
    await warnProactiveAuthReadOnce('google:mail_inbox', ['Personal', 'Work'], line);
    expect(calls.map((c) => c.key)).toEqual([
      'digby:proactive:auth-read-warn:google:mail_inbox:Personal',
      'digby:proactive:auth-read-warn:google:mail_inbox:Work',
    ]);
    expect(calls.every((c) => c.ttlSec === 86400)).toBe(true);
    expect(externalLines()).toEqual([line]);
    expect(warnedLines()).toEqual([]);

    // Everything latched → no claim round-trip and no emit.
    jest.clearAllMocks();
    calls.length = 0;
    await warnProactiveAuthReadOnce('google:mail_inbox', ['Personal', 'Work'], line);
    expect(calls).toEqual([]);
    expect(mockLogger.log).not.toHaveBeenCalled();

    // Lost claim (another process announced) → emit nothing, remember locally.
    __resetProactiveReadWarnLatchForTests();
    jest.clearAllMocks();
    registerSpawnClaimStore({
      ...store,
      claim: async () => false,
    });
    await warnProactiveAuthReadOnce('google:mail_sent', [], line);
    expect(mockLogger.log).not.toHaveBeenCalled();

    // Store error → fail-open: emit once, then the local window suppresses repeats.
    __resetProactiveReadWarnLatchForTests();
    jest.clearAllMocks();
    registerSpawnClaimStore({
      ...store,
      claim: async () => { throw new Error('redis unavailable'); },
    });
    await warnProactiveAuthReadOnce('google:mail_sent', [], line);
    await warnProactiveAuthReadOnce('google:mail_sent', [], line);
    expect(externalLines()).toEqual([line]);

    // Hung store (node-redis queues while reconnecting) → bounded by the 500 ms race, fail-open.
    __resetProactiveReadWarnLatchForTests();
    jest.clearAllMocks();
    registerSpawnClaimStore({
      ...store,
      claim: () => new Promise<boolean>(() => { /* never settles */ }),
    });
    const t0 = Date.now();
    await warnProactiveAuthReadOnce('google:docs', [], line);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(externalLines()).toEqual([line]);
    await warnProactiveAuthReadOnce('google:docs', [], line);
    expect(externalLines()).toEqual([line]);
  });
});
