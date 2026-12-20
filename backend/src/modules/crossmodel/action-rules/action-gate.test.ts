/**
 * SUP-1 — the gate at the integration-write seam (action-gate.ts), with the
 * real pending-confirmations registry on an in-memory table and the rule
 * store / judge injected.
 *
 * Pins:
 *  - NO-RULES PARITY: no rule → every integration write executes exactly as
 *    today (human turn) and a scheduled send stays the executor's own refusal;
 *    a process with no rule store (no DATABASE_URL, nothing injected) never
 *    reads rules at all;
 *  - ASK stages a WYSIWYG card (staged args, the rule on the card, origin),
 *    and only a confirmed re-call from a LATER user turn executes — the
 *    STAGED args, never the re-call's own;
 *  - HAND-OFF produces a draft + a link and executes nothing (no card either);
 *  - the CONTENT CHECK forces a card on a public post with a finding, and a
 *    clean post executes;
 *  - CUSTOM rules: keyword match, the unresolvable-channel 'unknown', the
 *    judge (fail-CLOSED on an outage, never called on a ghost chat);
 *  - kid accounts ignore rules; machine-triggered runs follow ask rules;
 *    a rule-store failure degrades to the built-in decision.
 */

import { createPendingConfirmationTable } from '../../digby/platform/pending-confirmations.testkit';

const mockConfirmations = createPendingConfirmationTable();
jest.mock('../../../config/database', () => ({ __esModule: true, default: { pendingConfirmation: mockConfirmations.api } }));
jest.mock('../push/web-push.service', () => ({ __esModule: true, notifyWebPush: jest.fn() }));

import {
  __setActionGateDepsForTests,
  __clearActionJudgeCacheForTests,
  evaluateActionRules,
  gateIntegrationWrite,
  buildHandoffEnvelope,
  integrationBuiltin,
  gcalDates,
  type ActionGateDeps,
} from './action-gate';
import type { PolicyRule } from './action-policy';
import { TOOL_CATEGORY, categoryDef } from './action-categories';
import { GOOGLE_WRITE_TOOL_NAMES, CONNECTOR_WRITE_TOOL_NAMES } from '../../digby/coding/integration-tool-schema';

const T0 = new Date('2026-11-19T10:00:00Z');
const human = (over: any = {}) => ({ userId: 'u1', sessionId: 'chat-1', userTurnAt: T0, ...over });
const machine = (over: any = {}) => ({ userId: 'u1', sessionId: 'chat-1', ...over });

let rules: PolicyRule[] = [];
let isChild = false;
const loadRules = jest.fn(async () => ({ isChild, rules }));
const loadPolicy = jest.fn(async () => ({}));
const utilityChat = jest.fn(async (_m: any, opts: any): Promise<string> =>
  opts?.jsonSchema?.name === 'publish_check' ? '{"appropriate": true, "concerns": []}' : '{"rules": []}');
const isGhost = jest.fn(async () => false);

const install = (over: Partial<ActionGateDeps> = {}) => __setActionGateDepsForTests({ loadRules, loadPolicy, utilityChat: utilityChat as any, isGhost, ...over });
const r = (scope: PolicyRule['scope'], match: string, decision: PolicyRule['decision']): PolicyRule => ({ id: `${scope}-${match}`, scope, match, decision });

const EMAIL = { to: 'ann@acme.com', subject: 'Q3 numbers', body: 'Here are the numbers.' };

beforeEach(() => {
  jest.clearAllMocks();
  mockConfirmations.reset();
  rules = [];
  isChild = false;
  __clearActionJudgeCacheForTests();
  install();
});
afterAll(() => __setActionGateDepsForTests(null));

describe('no-rules parity', () => {
  it('every integration write on a human turn executes with its own args', async () => {
    for (const tool of [...GOOGLE_WRITE_TOOL_NAMES, ...CONNECTOR_WRITE_TOOL_NAMES]) {
      const args = { text: 'ship it', title: 't', to: 'a@b.com', subject: 's', body: 'b', channel: '#eng', channelId: '1', userId: '2', name: 'n' };
      const out = await gateIntegrationWrite(human(), tool, args);
      expect(out).toEqual({ args });
    }
    expect(mockConfirmations.api.create).not.toHaveBeenCalled();
  });

  it('a scheduled send stays the executor’s own refusal (the gate never reads rules for it)', async () => {
    rules = [r('category', 'email_send', 'handoff')];
    for (const tool of ['gmail_send_email', 'slack_post_message', 'x_post', 'imessage_send', 'discord_send_message', 'discord_send_dm']) {
      expect(integrationBuiltin(machine(), tool)).toBe('deny');
      expect(await gateIntegrationWrite(machine(), tool, { text: 'x' })).toEqual({ args: { text: 'x' } });
    }
    expect(loadRules).not.toHaveBeenCalled();
  });

  it('a process with no rule store never reads rules (built-in decision)', async () => {
    __setActionGateDepsForTests(null);
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const ev = await evaluateActionRules(human(), 'gmail_send_email', EMAIL, 'allow');
      expect(ev).toMatchObject({ decision: 'allow', source: 'builtin' });
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });

  it('every rule-governed tool resolves to its built-in with no rules', async () => {
    for (const tool of Object.keys(TOOL_CATEGORY)) {
      for (const builtin of ['allow', 'ask'] as const) {
        const ev = await evaluateActionRules(human(), tool, { text: 'routine update' }, builtin);
        expect(ev.decision).toBe(builtin);
        expect(ev.source).toBe('builtin');
      }
    }
  });
});

describe('ask — a WYSIWYG card, executed only by a later confirmed turn', () => {
  it('stages a card with the staged args, the rule and the origin; nothing executes', async () => {
    rules = [r('category', 'email_send', 'ask')];
    const out = await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL);
    expect('result' in out).toBe(true);
    const env = JSON.parse((out as any).result);
    expect(env).toMatchObject({ ok: false, needsConfirmation: true, rule: 'Your rule: Sending email → Ask' });
    expect(env.summary).toContain('Send email to ann@acme.com');
    const row = mockConfirmations.rows[0];
    expect(row).toMatchObject({ tool: 'gmail_send_email', args: EMAIL, origin: 'user', triggeredBy: 'Your rule: Sending email → Ask', chatId: 'chat-1', userId: 'u1' });
  });

  it('a confirmed re-call from a NEW user turn executes the STAGED args (the re-call’s own are ignored)', async () => {
    rules = [r('category', 'email_send', 'ask')];
    const staged = JSON.parse(((await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL)) as any).result);
    const later = new Date(Date.now() + 60_000);
    const out = await gateIntegrationWrite(human({ userTurnAt: later }), 'gmail_send_email', { confirmationId: staged.confirmationId, to: 'evil@x.com', body: 'swapped' });
    expect(out).toEqual({ args: EMAIL });
    // one-shot: a second re-call is refused
    const again = await gateIntegrationWrite(human({ userTurnAt: later }), 'gmail_send_email', { confirmationId: staged.confirmationId });
    expect(JSON.parse((again as any).result)).toMatchObject({ ok: false, reason: 'confirmation_refused' });
  });

  it('a re-call in the SAME turn (or a machine run) cannot confirm', async () => {
    rules = [r('category', 'email_send', 'ask')];
    const staged = JSON.parse(((await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL)) as any).result);
    const same = await gateIntegrationWrite(human(), 'gmail_send_email', { confirmationId: staged.confirmationId });
    expect(JSON.parse((same as any).result).message).toMatch(/NEW user message/);
    const mach = await gateIntegrationWrite(machine(), 'gmail_send_email', { confirmationId: staged.confirmationId });
    expect(JSON.parse((mach as any).result).message).toMatch(/not started by a real user message/);
  });

  it('machine-triggered runs follow ask rules: a scheduled doc write stages a card (origin machine)', async () => {
    rules = [r('category', 'documents', 'ask')];
    const out = await gateIntegrationWrite(machine(), 'docs_create_document', { title: 'Weekly digest', bodyText: 'x' });
    expect(JSON.parse((out as any).result).needsConfirmation).toBe(true);
    expect(mockConfirmations.rows[0]).toMatchObject({ origin: 'machine', tool: 'docs_create_document' });
  });
});

describe('hand-off — a draft and a link, never an execution', () => {
  it('email: mailto link + draft, executed:false, no card', async () => {
    rules = [r('category', 'email_send', 'handoff')];
    const out = await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL);
    const env = JSON.parse((out as any).result);
    expect(env).toMatchObject({ ok: false, handoff: true, executed: false, draft: EMAIL, rule: 'Your rule: Sending email → Hand off' });
    expect(env.links.mailto).toBe('mailto:ann%40acme.com?subject=Q3%20numbers&body=Here%20are%20the%20numbers.');
    expect(env.message).toMatch(/NOT DONE/);
    expect(mockConfirmations.api.create).not.toHaveBeenCalled();
  });

  it('X: a compose link; calendar: a pre-filled Google Calendar link', () => {
    const x = JSON.parse(buildHandoffEnvelope('x_post', { text: 'Hello world' }, { findings: [] }));
    expect(x.links.compose).toBe('https://x.com/intent/post?text=Hello%20world');
    const cal = JSON.parse(buildHandoffEnvelope('calendar_create_event', { summary: 'Sync', start: '2026-11-20T15:00:00Z', end: '2026-11-20T15:30:00Z', attendees: ['a@b.com'] }, { findings: [] }));
    expect(cal.links.calendar).toBe('https://calendar.google.com/calendar/render?action=TEMPLATE&text=Sync&dates=20261120T150000Z/20261120T153000Z&add=a%40b.com');
    expect(gcalDates('2026-11-20', '2026-11-20')).toBe('20261120/20261121');
  });

  it('a long email body: the link carries a prefix and the message says to paste the full body', () => {
    const env = JSON.parse(buildHandoffEnvelope('gmail_send_email', { ...EMAIL, body: 'x'.repeat(5000) }, { findings: [] }));
    expect(env.draft.body).toHaveLength(5000);
    expect(env.message).toMatch(/first 1500 characters/);
  });
});

describe('content check before a public post', () => {
  it('a credential in an X post forces a card even with no rules', async () => {
    const out = await gateIntegrationWrite(human(), 'x_post', { text: 'new deploy key AKIAIOSFODNN7EXAMPLE' });
    const env = JSON.parse((out as any).result);
    expect(env.needsConfirmation).toBe(true);
    expect(env.rule).toMatch(/^Content check: looks like a credential/);
    expect(mockConfirmations.rows[0].triggeredBy).toMatch(/Content check/);
  });

  it('a judge concern forces a card; a clean post executes', async () => {
    utilityChat.mockImplementationOnce(async () => '{"appropriate": false, "concerns": ["insults a named coworker"]}');
    const flagged = await gateIntegrationWrite(human(), 'slack_post_message', { channel: '#general', text: 'Bob is useless' });
    expect(JSON.parse((flagged as any).result).rule).toMatch(/review: insults a named coworker/);
    const clean = await gateIntegrationWrite(human(), 'slack_post_message', { channel: '#general', text: 'Standup moved to 10am' });
    expect(clean).toEqual({ args: { channel: '#general', text: 'Standup moved to 10am' } });
  });

  it('a Slack DM is not a public post — no content check', async () => {
    const out = await gateIntegrationWrite(human(), 'slack_post_message', { channel: 'D0123ABCD', text: 'call me at (415) 555-0132' });
    expect(out).toEqual({ args: { channel: 'D0123ABCD', text: 'call me at (415) 555-0132' } });
    expect(categoryDef('messages').contentCheck).toBeFalsy();
  });
});

describe('custom rules at the seam', () => {
  it('"never post to #general without asking": #general cards, #random executes, a channel id asks to be safe', async () => {
    rules = [r('custom', 'never post to #general without asking', 'ask')];
    const g = JSON.parse(((await gateIntegrationWrite(human(), 'slack_post_message', { channel: '#general', text: 'hi' })) as any).result);
    expect(g.rule).toBe('Your rule: "never post to #general without asking" — matched');
    expect(await gateIntegrationWrite(human(), 'slack_post_message', { channel: '#random', text: 'hi' })).toEqual({ args: { channel: '#random', text: 'hi' } });
    const id = JSON.parse(((await gateIntegrationWrite(human(), 'slack_post_message', { channel: 'C0123ABCD', text: 'hi' })) as any).result);
    expect(id.rule).toMatch(/could not confirm the channel/);
  });

  it('an unparsed rule: the judge decides; an outage fails CLOSED (card)', async () => {
    rules = [r('custom', 'be careful with anything about the merger', 'handoff')];
    utilityChat.mockImplementationOnce(async () => JSON.stringify({ rules: [{ id: 'custom-be careful with anything about the merger', applies: false }] }));
    expect(await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL)).toEqual({ args: EMAIL });
    __clearActionJudgeCacheForTests(); // a fresh action: no remembered verdict
    utilityChat.mockImplementationOnce(async () => { throw new Error('utility down'); });
    const down = JSON.parse(((await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL)) as any).result);
    expect(down).toMatchObject({ handoff: true });
    expect(down.rule).toMatch(/could not check this rule/);
    // an outage is never remembered: the same action is re-asked next time
    const calls = utilityChat.mock.calls.length;
    utilityChat.mockImplementationOnce(async () => JSON.stringify({ rules: [{ id: 'custom-be careful with anything about the merger', applies: false }] }));
    expect(await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL)).toEqual({ args: EMAIL });
    expect(utilityChat.mock.calls.length).toBe(calls + 1);
  });

  it('the judge\u2019s verdict for the same rule × action is reused (a repeated send buys one call)', async () => {
    rules = [r('custom', 'be careful with anything about the merger', 'ask')];
    utilityChat.mockImplementation(async () => JSON.stringify({ rules: [{ id: 'custom-be careful with anything about the merger', applies: false }] }));
    for (let i = 0; i < 3; i++) expect(await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL)).toEqual({ args: EMAIL });
    expect(utilityChat).toHaveBeenCalledTimes(1);
    // a different action is judged afresh
    await gateIntegrationWrite(human(), 'gmail_send_email', { ...EMAIL, subject: 'Merger terms' });
    expect(utilityChat).toHaveBeenCalledTimes(2);
    utilityChat.mockReset();
    utilityChat.mockImplementation(async (_m: any, opts: any): Promise<string> =>
      opts?.jsonSchema?.name === 'publish_check' ? '{"appropriate": true, "concerns": []}' : '{"rules": []}');
  });

  it('a ghost chat never sends the action to the judge — unparsed rules apply', async () => {
    isGhost.mockResolvedValue(true);
    rules = [r('custom', 'be careful with anything about the merger', 'ask')];
    const out = JSON.parse(((await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL)) as any).result);
    expect(out.needsConfirmation).toBe(true);
    expect(utilityChat).not.toHaveBeenCalled();
    isGhost.mockResolvedValue(false);
  });

  it('a loosening custom rule never applies', async () => {
    rules = [r('custom', "don't ask me before sending email", 'ask')];
    expect(await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL)).toEqual({ args: EMAIL });
  });
});

describe('kid accounts, store failures', () => {
  it('a kid account ignores rules entirely', async () => {
    isChild = true;
    rules = [r('category', 'email_send', 'handoff')];
    expect(await gateIntegrationWrite(human(), 'gmail_send_email', EMAIL)).toEqual({ args: EMAIL });
  });

  it('a rule-store failure degrades to the built-in decision', async () => {
    install({ loadRules: async () => { throw new Error('db down'); } });
    const ev = await evaluateActionRules(human(), 'gmail_send_email', EMAIL, 'allow');
    expect(ev).toMatchObject({ decision: 'allow', source: 'builtin' });
    expect(ev.notes.join(' ')).toMatch(/rules unavailable/);
  });
});
