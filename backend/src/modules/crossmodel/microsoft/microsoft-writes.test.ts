/**
 * AGT-3 — Microsoft 365 WRITE gating, the Google-writes rules applied:
 *  - sends and posts need a human-attended turn; a scheduled / automatic run is
 *    refused BEFORE any Graph lookup (and drafts / events / uploads still run);
 *  - every Microsoft write maps to a SUP-1 category (the action-categories pin
 *    iterates INTEGRATION_WRITE_TOOL_NAMES, which carries them);
 *  - the approval rules govern them: a machine-run send is the executor's own
 *    refusal, a hand-off rule answers an Outlook compose deep link, an ask rule
 *    stages a confirm card, and nothing executes in either case.
 */
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() }, redisSubscriber: { subscribe: jest.fn(), on: jest.fn() } }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../github/github-mcp', () => ({ __esModule: true }));
jest.mock('../google/google-mcp', () => ({ __esModule: true, runGoogleWriteTool: jest.fn(), resolveGoogleAccount: jest.fn() }));
jest.mock('../slack/slack-mcp', () => ({ __esModule: true }));
jest.mock('../asana/asana-mcp', () => ({ __esModule: true }));
jest.mock('../x/x-mcp', () => ({ __esModule: true }));
jest.mock('../xero/xero-mcp', () => ({ __esModule: true }));
jest.mock('../plaid/plaid-mcp', () => ({ __esModule: true }));
jest.mock('../imessage/imessage.service', () => ({ __esModule: true, getPrimaryAgent: jest.fn(), isOnline: jest.fn() }));
jest.mock('../imessage/agent-link', () => ({ __esModule: true, agentBroker: { dispatch: jest.fn() } }));
const mockRunWrite = jest.fn();
const mockRunRead = jest.fn();
jest.mock('./microsoft-graph', () => ({ runMicrosoftWrite: (...a: any[]) => mockRunWrite(...a), runMicrosoftRead: (...a: any[]) => mockRunRead(...a) }));
const mockConfirm = { rows: [] as any[] };
jest.mock('../../digby/platform/pending-confirmations', () => ({
  CONFIRMATION_TTL_MS: 7 * 86_400_000,
  registerPendingConfirmation: jest.fn(async (input: any) => { const id = `conf-${mockConfirm.rows.length + 1}`; mockConfirm.rows.push({ id, ...input }); return { id, ok: true }; }),
  consumePendingConfirmation: jest.fn(async () => ({ ok: false, reason: 'unknown' })),
}));

import { executeIntegrationTool } from '../../digby/coding/coding-integrations';
import { INTEGRATION_WRITE_TOOL_NAMES, MICROSOFT_WRITE_TOOL_NAMES, HUMAN_TURN_MICROSOFT_WRITES } from '../../digby/coding/integration-tool-schema';
import { categorizeTool, NEVER_AUTO_APPROVABLE_CATEGORIES, TOOL_CATEGORY } from '../action-rules/action-categories';
import { integrationBuiltin, gateIntegrationWrite, buildHandoffEnvelope, __setActionGateDepsForTests, summarizeRuleGovernedCall } from '../action-rules/action-gate';
import { describeAction } from '../action-rules/custom-rules';
import type { PolicyRule } from '../action-rules/action-policy';

const T0 = new Date('2026-11-20T10:00:00Z');
const human = { userTurnAt: T0 };
const SEND = { to: 'ann@fabrikam.example', subject: 'Q3', body: 'Numbers attached.' };

let rules: PolicyRule[] = [];
const r = (scope: PolicyRule['scope'], match: string, decision: PolicyRule['decision']): PolicyRule => ({ id: `${scope}-${match}`, scope, match, decision });

beforeEach(() => {
  jest.clearAllMocks();
  mockConfirm.rows = [];
  rules = [];
  process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
  __setActionGateDepsForTests({ loadRules: async () => ({ isChild: false, rules }), loadPolicy: async () => ({}), utilityChat: async () => '{"appropriate": true, "concerns": []}', isGhost: async () => false });
});
afterAll(() => { __setActionGateDepsForTests(null); delete process.env.MS_GRAPH_CLIENT_ID; });

describe('executor gating (coding-integrations.ts)', () => {
  it.each([...HUMAN_TURN_MICROSOFT_WRITES])('%s on a MACHINE run is refused before any lookup', async (tool) => {
    const out = JSON.parse(await executeIntegrationTool('u1', tool, { ...SEND, messageId: 'm', teamId: 't', channelId: 'c', chatId: 'x', text: 'hi' }));
    expect(out).toMatchObject({ ok: false, tool, reason: 'machine_run' });
    expect(out.message).toMatch(/^NOT SENT: a machine-triggered run may not/);
    expect(mockRunWrite).not.toHaveBeenCalled();
  });
  it('the email refusal points at the draft tool; the Teams one says to put the text in the answer', async () => {
    expect(JSON.parse(await executeIntegrationTool('u1', 'outlook_send_mail', SEND)).message).toContain('outlook_create_draft');
    expect(JSON.parse(await executeIntegrationTool('u1', 'teams_send_chat_message', { chatId: 'c', text: 't' })).message).toContain('put the draft text in your answer');
  });
  it.each(['outlook_create_draft', 'outlook_create_event', 'outlook_update_event', 'onedrive_upload_file'])('%s runs unattended (reversible, own account)', async (tool) => {
    mockRunWrite.mockResolvedValue({ ok: true, text: 'done — eventId AAMkFAKE-1', account: 'Test User <t@contoso.example>', ids: { eventId: 'AAMkFAKE-1' } });
    const out = JSON.parse(await executeIntegrationTool('u1', tool, { subject: 's' }));
    expect(out).toMatchObject({ ok: true, tool, ids: { eventId: 'AAMkFAKE-1' }, account: 'Test User <t@contoso.example>' });
    expect(mockRunWrite).toHaveBeenCalledWith('u1', tool, { subject: 's' });
  });
  it('a send on a human-attended turn runs and answers the JSON envelope', async () => {
    mockRunWrite.mockResolvedValue({ ok: true, text: 'Email sent from Test User to ann@fabrikam.example', account: 'Test User', ids: {} });
    const out = JSON.parse(await executeIntegrationTool('u1', 'outlook_send_mail', SEND, human));
    expect(out).toMatchObject({ ok: true, tool: 'outlook_send_mail', message: expect.stringContaining('Email sent') });
  });
  it('reads pass straight through as text; nothing runs when the instance is not configured', async () => {
    mockRunRead.mockResolvedValue('[Outlook Mail — 0 message(s)]');
    expect(await executeIntegrationTool('u1', 'outlook_search_mail', { query: 'x' })).toBe('[Outlook Mail — 0 message(s)]');
    delete process.env.MS_GRAPH_CLIENT_ID;
    expect(JSON.parse(await executeIntegrationTool('u1', 'outlook_search_mail', {}, human))).toMatchObject({ ok: false, reason: 'not_configured' });
    expect(JSON.parse(await executeIntegrationTool('u1', 'outlook_send_mail', SEND, human))).toMatchObject({ ok: false, reason: 'not_configured' });
    expect(mockRunWrite).not.toHaveBeenCalled();
  });
  it('a thrown write never rejects — it is an ok:false envelope', async () => {
    mockRunWrite.mockRejectedValue(new Error('boom'));
    expect(JSON.parse(await executeIntegrationTool('u1', 'outlook_create_event', { subject: 's' }))).toMatchObject({ ok: false, reason: 'error', message: expect.stringContaining('boom') });
  });
});

describe('SUP-1 categories', () => {
  it('every Microsoft write is a connector write with a category (the pin)', () => {
    for (const t of MICROSOFT_WRITE_TOOL_NAMES) {
      expect(INTEGRATION_WRITE_TOOL_NAMES.has(t)).toBe(true);
      expect({ t, category: categorizeTool(t) }).toEqual({ t, category: expect.any(String) });
    }
  });
  it('maps each write to the right category, none of them never-auto-approvable', () => {
    expect(Object.fromEntries(MICROSOFT_WRITE_TOOL_NAMES.map((t) => [t, TOOL_CATEGORY[t]]))).toEqual({
      outlook_send_mail: 'email_send',
      outlook_reply: 'email_send',
      outlook_create_draft: 'documents',
      outlook_create_event: 'calendar',
      outlook_update_event: 'calendar',
      teams_post_channel_message: 'public_post',
      teams_send_chat_message: 'messages',
      onedrive_upload_file: 'documents',
    });
    for (const t of MICROSOFT_WRITE_TOOL_NAMES) expect(NEVER_AUTO_APPROVABLE_CATEGORIES.has(categorizeTool(t)!)).toBe(false);
  });
  it('describeAction reads the Microsoft args (recipients split for domain rules, Teams targets)', () => {
    expect(describeAction('outlook_send_mail', { to: 'ann@fabrikam.example, bob@acme.example', subject: 'Q3', body: 'b' })).toMatchObject({ category: 'email_send', targets: ['ann@fabrikam.example', 'bob@acme.example'], subject: 'Q3' });
    expect(describeAction('teams_post_channel_message', { channelId: '19:ABC@thread.tacv2', text: 'hi' })).toMatchObject({ category: 'public_post', targets: ['19:abc@thread.tacv2'], text: 'hi' });
    expect(summarizeRuleGovernedCall('outlook_send_mail', SEND)).toBe('Send email from Outlook to ann@fabrikam.example — "Q3": Numbers attached.');
  });
});

describe('SUP-1 gate', () => {
  it('built-in: sends deny on a machine run (the executor refuses), allow on a human turn; drafts allow unattended', () => {
    for (const t of HUMAN_TURN_MICROSOFT_WRITES) {
      expect(integrationBuiltin({}, t)).toBe('deny');
      expect(integrationBuiltin({ userTurnAt: T0 }, t)).toBe('allow');
    }
    expect(integrationBuiltin({}, 'outlook_create_draft')).toBe('allow');
    delete process.env.MS_GRAPH_CLIENT_ID;
    expect(integrationBuiltin({ userTurnAt: T0 }, 'outlook_create_draft')).toBe('deny');
  });
  it('no rules: a human-turn send passes through with its own args', async () => {
    expect(await gateIntegrationWrite({ userId: 'u1', sessionId: 'chat-1', userTurnAt: T0 }, 'outlook_send_mail', SEND)).toEqual({ args: SEND });
  });
  it('a machine-run send never reads rules — the executor answers', async () => {
    rules = [r('category', 'email_send', 'handoff')];
    expect(await gateIntegrationWrite({ userId: 'u1', sessionId: 'chat-1' }, 'outlook_send_mail', SEND)).toEqual({ args: SEND });
  });
  it('a hand-off rule answers the draft with an Outlook compose deep link and does NOT execute', async () => {
    rules = [r('category', 'email_send', 'handoff')];
    const out = await gateIntegrationWrite({ userId: 'u1', sessionId: 'chat-1', userTurnAt: T0 }, 'outlook_send_mail', SEND);
    expect('result' in out).toBe(true);
    const env = JSON.parse((out as any).result);
    expect(env).toMatchObject({ ok: false, handoff: true, executed: false, draft: SEND });
    expect(env.links.outlook).toBe('https://outlook.office.com/mail/deeplink/compose?to=ann%40fabrikam.example&subject=Q3&body=Numbers%20attached.');
    expect(env.links.mailto).toMatch(/^mailto:ann%40fabrikam\.example\?subject=Q3&body=/);
  });
  it('hand-off envelopes for calendar (pre-filled Outlook event) and Teams (copy the text)', () => {
    const cal = JSON.parse(buildHandoffEnvelope('outlook_create_event', { subject: 'Kickoff', start: '2026-11-20T10:00:00Z', end: '2026-11-20T11:00:00Z', attendees: ['ann@fabrikam.example'] }, { findings: [] }));
    expect(cal.links.calendar).toBe('https://outlook.office.com/calendar/0/deeplink/compose?subject=Kickoff&startdt=2026-11-20T10%3A00%3A00Z&enddt=2026-11-20T11%3A00%3A00Z&to=ann%40fabrikam.example');
    const teams = JSON.parse(buildHandoffEnvelope('teams_send_chat_message', { chatId: '19:x', text: 'On it' }, { findings: [] }));
    expect(teams).toMatchObject({ draft: { chatId: '19:x', text: 'On it' }, executed: false });
    expect(teams.message).toMatch(/Microsoft Teams/);
  });
  it('an ask rule stages a confirm card for a Teams post instead of posting', async () => {
    rules = [r('tool', 'teams_post_channel_message', 'ask')];
    const out = await gateIntegrationWrite({ userId: 'u1', sessionId: 'chat-1', userTurnAt: T0 }, 'teams_post_channel_message', { teamId: 't', channelId: 'c', text: 'Deployed.' });
    expect('result' in out).toBe(true);
    expect(JSON.parse((out as any).result)).toMatchObject({ needsConfirmation: true });
    expect(mockConfirm.rows).toHaveLength(1);
  });
});
