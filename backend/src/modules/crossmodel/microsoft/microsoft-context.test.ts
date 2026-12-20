/**
 * AGT-3 — Microsoft accounts in integration CONTEXT and HEALTH, the way Google
 * is included:
 *  - intent detection (mail / calendar / Teams / files);
 *  - integration-context.ts prefetches Outlook mail / calendar / Teams chats
 *    into a labeled block — only when the instance is configured, the user is
 *    connected, and the feature is not switched off;
 *  - the [YOUR INTEGRATION STATUS] block lists Microsoft 365 (connected, its
 *    enabled features) only where the instance offers it.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
const mockRedis = { get: jest.fn(), setEx: jest.fn(), del: jest.fn(), set: jest.fn(), publish: jest.fn() };
jest.mock('../../../config/redis', () => ({ __esModule: true, default: mockRedis }));
const mockPrisma: any = {
  microsoftOAuthToken: { findUnique: jest.fn() },
  googleOAuthToken: { findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
  gitHubOAuthToken: { findFirst: jest.fn(async () => null) },
  xOAuthToken: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  xeroOAuthToken: { findFirst: jest.fn(async () => null) },
  plaidAccessToken: { findFirst: jest.fn(async () => null) },
  slackOAuthToken: { findFirst: jest.fn(async () => null) },
  asanaOAuthToken: { findFirst: jest.fn(async () => null) },
  telegramLink: { findFirst: jest.fn(async () => null) },
  integrationHealth: { findUnique: jest.fn(async () => null), upsert: jest.fn(async () => null) },
  codingCredential: { findFirst: jest.fn(), findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
const mockMs = {
  searchMail: jest.fn(async () => '[Outlook Mail — Test User — 2 message(s)]\n1. Q3 invoice'),
  listEvents: jest.fn(async () => '[Outlook Calendar — Test User — 1 event(s)]\n1. Design review'),
  listChats: jest.fn(async () => '[Teams chats — Test User — 1 chat(s)]\n1. Launch crew'),
};
jest.mock('./microsoft-graph', () => mockMs);
// Families that are not under test stay quiet.
jest.mock('../x/intent-detector', () => ({
  __esModule: true,
  detectXIntent: () => ({ search: false, trends: false, profile: false, tweet: false, post: false, reply: false, like: false, retweet: false, follow: false }),
  hasReadIntent: () => false, hasAnyXIntent: () => false, extractXContext: () => ({ searchQuery: '' }),
}));
jest.mock('../imessage/imessage.service', () => ({ __esModule: true, getPrimaryAgent: jest.fn(async () => null), isOnline: jest.fn(() => false), listAgents: jest.fn(async () => []), agentDisplayName: () => 'Mac', selectAgent: jest.fn() }));
jest.mock('../context.service', () => ({ __esModule: true, default: { loadChatContext: jest.fn(), loadSessionContext: jest.fn() } }));
jest.mock('../rag.service', () => ({ retrieveChunks: jest.fn(), retrieveCrossProjectChunks: jest.fn(), buildContextBlock: jest.fn(), buildCrossProjectBlock: jest.fn() }));
jest.mock('../langgraph/memory.graph', () => ({ getEnrichedContext: jest.fn(), getProjectSettings: jest.fn() }));
jest.mock('../../digby/coding/credentials.service', () => ({ listShellCredentialNames: jest.fn(async () => []) }));

import { detectMicrosoftIntent, hasAnyMicrosoftIntent } from './microsoft-intent';
import { buildIntegrationContext } from '../integration-context';
import { buildIntegrationStatusBlock } from '../../digby/chat-agent/chat-context';

const send = jest.fn();
const ROW = { userId: 'u1', email: 'test.user@contoso.example', disabledFeatures: [] as string[], scopes: ['mail.readwrite', 'mail.send', 'calendars.readwrite'] };

beforeEach(() => {
  jest.clearAllMocks();
  process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
  delete process.env.MS_GRAPH_FEATURES;
  mockRedis.get.mockResolvedValue(null);
  mockPrisma.microsoftOAuthToken.findUnique.mockResolvedValue({ ...ROW });
});
afterAll(() => { delete process.env.MS_GRAPH_CLIENT_ID; });

describe('intent', () => {
  it('generic email / calendar wording and explicit Microsoft names', () => {
    expect(detectMicrosoftIntent('any new emails from Ann?')).toMatchObject({ mail: true, calendar: false });
    expect(detectMicrosoftIntent("what's on my calendar tomorrow")).toMatchObject({ calendar: true, mail: false });
    expect(detectMicrosoftIntent('check outlook')).toMatchObject({ mail: true });
    expect(detectMicrosoftIntent('catch me up on my Teams chats')).toMatchObject({ teams: true });
    expect(detectMicrosoftIntent('find the deck on SharePoint')).toMatchObject({ files: true });
    expect(hasAnyMicrosoftIntent(detectMicrosoftIntent('our teams are growing fast'))).toBe(false);
    expect(hasAnyMicrosoftIntent(detectMicrosoftIntent('summarize current events'))).toBe(false);
  });
});

describe('integration context', () => {
  it('prefetches Outlook mail + calendar into a labeled Microsoft 365 block (quick Graph options)', async () => {
    const { additionalContext } = await buildIntegrationContext({ userId: 'u1', message: 'Any new emails, and what meetings are on my calendar?', sendEvent: send });
    expect(additionalContext).toContain('═══ MICROSOFT 365 DATA (fetched for this query) ═══');
    expect(additionalContext).toContain('1. Q3 invoice');
    expect(additionalContext).toContain('1. Design review');
    expect(mockMs.searchMail).toHaveBeenCalledWith('u1', { limit: 10 }, { quick: true });
    expect(mockMs.listEvents).toHaveBeenCalledWith('u1', { daysAhead: 7, limit: 15 }, { quick: true });
    expect(mockMs.listChats).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('progress', expect.objectContaining({ stage: 'microsoft' }));
  });
  it('Teams chats on a Teams message', async () => {
    const { additionalContext } = await buildIntegrationContext({ userId: 'u1', message: 'catch me up on my Teams chats', sendEvent: send });
    expect(additionalContext).toContain('1. Launch crew');
  });
  it('a feature the user switched off is not fetched', async () => {
    mockPrisma.microsoftOAuthToken.findUnique.mockResolvedValue({ ...ROW, disabledFeatures: ['mail'] });
    await buildIntegrationContext({ userId: 'u1', message: 'any new emails?', sendEvent: send });
    expect(mockMs.searchMail).not.toHaveBeenCalled();
  });
  it('nothing when not configured, not connected, or no intent', async () => {
    delete process.env.MS_GRAPH_CLIENT_ID;
    expect((await buildIntegrationContext({ userId: 'u1', message: 'any new emails?', sendEvent: send })).additionalContext ?? '').not.toContain('MICROSOFT 365');
    expect(mockPrisma.microsoftOAuthToken.findUnique).not.toHaveBeenCalled();
    process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
    mockPrisma.microsoftOAuthToken.findUnique.mockResolvedValue(null);
    await buildIntegrationContext({ userId: 'u1', message: 'any new emails?', sendEvent: send });
    mockPrisma.microsoftOAuthToken.findUnique.mockResolvedValue({ ...ROW });
    await buildIntegrationContext({ userId: 'u1', message: 'write me a haiku', sendEvent: send });
    expect(mockMs.searchMail).not.toHaveBeenCalled();
  });
  it('a failing leg never breaks the turn', async () => {
    mockMs.searchMail.mockRejectedValueOnce(new Error('boom'));
    const { additionalContext } = await buildIntegrationContext({ userId: 'u1', message: 'emails and my calendar', sendEvent: send });
    expect(additionalContext).toContain('1. Design review');
  });
});

describe('integration status block', () => {
  it('connected: the account and its enabled features', async () => {
    const block = await buildIntegrationStatusBlock('u1');
    expect(block).toContain('• Microsoft 365: ✅ CONNECTED — test.user@contoso.example — Outlook mail, Outlook calendar');
  });
  it('configured but not connected: the Connect pointer', async () => {
    mockPrisma.microsoftOAuthToken.findUnique.mockResolvedValue(null);
    expect(await buildIntegrationStatusBlock('u1')).toContain('• Microsoft 365: ❌ Not connected — connect in Account → Integrations');
  });
  it('not configured on the instance: no Microsoft line at all (never a dead Connect pointer)', async () => {
    delete process.env.MS_GRAPH_CLIENT_ID;
    expect(await buildIntegrationStatusBlock('u1')).not.toContain('Microsoft 365');
  });
});
