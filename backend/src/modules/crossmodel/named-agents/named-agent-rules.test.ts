/**
 * SUP-2 — a named agent's approval rules: TIGHTEN-ONLY over the owner's SUP-1
 * rules, at write (validation), at read (the stored JSON) and at decision time
 * (the resolver and the real gate, with the real pending-confirmations
 * registry on an in-memory table).
 *
 * Pins:
 *  - an agent rule can never be `allow`, and a stored `allow` is dropped;
 *  - an agent rule RAISES the decision (the owner's allow → ask / hand-off)
 *    and can NEVER lower it (the owner's hand-off, the instance floor, a
 *    never-auto-approvable category, the built-in refusal all stand);
 *  - the card names the agent's rule; the owner's own rules read as before;
 *  - an UNATTENDED run (schedule firing — no user turn) whose agent rule says
 *    ask stages a pending confirmation (origin machine) — the inbox item —
 *    and executes nothing; never a silent auto-allow;
 *  - no agent (or an unreadable agent row) = the owner's rules exactly.
 */

import { createPendingConfirmationTable } from '../../digby/platform/pending-confirmations.testkit';

const mockConfirmations = createPendingConfirmationTable();
jest.mock('../../../config/database', () => ({ __esModule: true, default: { pendingConfirmation: mockConfirmations.api } }));
jest.mock('../push/web-push.service', () => ({ __esModule: true, notifyWebPush: jest.fn() }));

import { __setActionGateDepsForTests, __clearActionJudgeCacheForTests, evaluateActionRules, gateIntegrationWrite, type ActionGateDeps } from '../action-rules/action-gate';
import { resolveActionDecision, type PolicyRule } from '../action-rules/action-policy';
import { describeAction } from '../action-rules/custom-rules';
import {
  namedAgentRuleHits,
  normalizeNamedAgentRules,
  validateNamedAgentRule,
  validateNamedAgentRules,
  type NamedAgentRule,
} from './named-agent-rules';

const T0 = new Date('2026-11-21T10:00:00Z');
const human = (over: any = {}) => ({ userId: 'u1', sessionId: 'agent-chat-1', userTurnAt: T0, permissionMode: 'auto', ...over });
const machine = (over: any = {}) => ({ userId: 'u1', sessionId: 'agent-chat-1', ...over });
let n = 0;
const mkId = () => `rid${++n}`;

const userRule = (scope: PolicyRule['scope'], match: string, decision: PolicyRule['decision']): PolicyRule => ({ id: `u-${scope}-${match}`, scope, match, decision });
const agentRule = (scope: NamedAgentRule['scope'], match: string, decision: NamedAgentRule['decision']): NamedAgentRule => ({ id: `a-${scope}-${match}`, scope, match, decision, note: null });

describe('validation and the stored JSON', () => {
  it('refuses allow, accepts ask / hand-off, refuses loosening custom text and unknown vocabulary', () => {
    expect(validateNamedAgentRule({ scope: 'category', match: 'email_send', decision: 'allow' }, mkId)).toMatchObject({ ok: false, error: expect.stringMatching(/more careful/) });
    expect(validateNamedAgentRule({ scope: 'category', match: 'email_send', decision: 'ask' }, mkId)).toMatchObject({ ok: true, rule: { scope: 'category', match: 'email_send', decision: 'ask' } });
    expect(validateNamedAgentRule({ scope: 'tool', match: 'x_post', decision: 'handoff' }, mkId)).toMatchObject({ ok: true });
    expect(validateNamedAgentRule({ scope: 'custom', match: 'never post to #general without asking', decision: 'ask' }, mkId)).toMatchObject({ ok: true });
    expect(validateNamedAgentRule({ scope: 'custom', match: 'no need to confirm before emailing', decision: 'ask' }, mkId)).toMatchObject({ ok: false });
    expect(validateNamedAgentRule({ scope: 'tool', match: 'definitely_not_a_tool', decision: 'ask' }, mkId)).toMatchObject({ ok: false });
    expect(validateNamedAgentRules([
      { scope: 'category', match: 'calendar', decision: 'ask' },
      { scope: 'category', match: 'calendar', decision: 'handoff' },
    ], mkId)).toMatchObject({ ok: false });
  });

  it('drops a stored allow (and malformed rows) on read — dropping can only fall back to the owner\'s rules', () => {
    expect(normalizeNamedAgentRules([
      { id: 'a', scope: 'category', match: 'email_send', decision: 'allow' },
      { id: 'b', scope: 'category', match: 'email_send', decision: 'ask' },
      { id: 'c', scope: 'teleport', match: 'x', decision: 'ask' },
      null, 'junk',
    ])).toEqual([{ id: 'b', scope: 'category', match: 'email_send', decision: 'ask', note: null }]);
    expect(normalizeNamedAgentRules(null)).toEqual([]);
  });
});

describe('the resolver: agent rules only tighten', () => {
  const call = (tool: string, args: any) => {
    const action = describeAction(tool, args)!;
    return { tool, category: action.category, action };
  };
  const resolve = (opts: { tool: string; args: any; userRules?: PolicyRule[]; agentRules?: NamedAgentRule[]; builtin?: any; machine?: boolean; instance?: any }) => {
    const c = call(opts.tool, opts.args);
    const hits = namedAgentRuleHits('Inbox triage', opts.agentRules ?? [], c).hits;
    return resolveActionDecision({
      tool: opts.tool, category: c.category, builtin: opts.builtin ?? 'allow', rules: opts.userRules ?? [],
      customHits: hits, instance: opts.instance ?? {}, machineTriggered: opts.machine === true, permissionMode: 'auto',
    });
  };
  const EVENT = { summary: 'Sync', start: '2026-11-22T10:00:00Z', end: '2026-11-22T10:30:00Z' };

  it('the owner\'s allow is raised to the agent\'s ask (and the card names the agent\'s rule)', () => {
    const r = resolve({ tool: 'calendar_create_event', args: EVENT, builtin: 'ask', userRules: [userRule('category', 'calendar', 'allow')], agentRules: [agentRule('category', 'calendar', 'ask')] });
    expect(r.decision).toBe('ask');
    expect(r.triggeredBy).toBe('The agent "Inbox triage"\'s rule: Calendar changes → Ask');
  });

  it('an agent ask can never lower the owner\'s hand-off, the admin floor or the built-in refusal', () => {
    expect(resolve({ tool: 'calendar_create_event', args: EVENT, userRules: [userRule('category', 'calendar', 'handoff')], agentRules: [agentRule('category', 'calendar', 'ask')] }))
      .toMatchObject({ decision: 'handoff', source: 'user_rule' });
    expect(resolve({ tool: 'calendar_create_event', args: EVENT, instance: { floors: { calendar: 'handoff' } }, agentRules: [agentRule('category', 'calendar', 'ask')] }))
      .toMatchObject({ decision: 'handoff', source: 'instance' });
    expect(resolve({ tool: 'calendar_create_event', args: EVENT, builtin: 'deny', agentRules: [agentRule('category', 'calendar', 'ask')] }))
      .toMatchObject({ decision: 'deny' });
  });

  it('an agent hand-off beats the owner\'s ask; a tool rule matches only its tool', () => {
    expect(resolve({ tool: 'calendar_create_event', args: EVENT, userRules: [userRule('category', 'calendar', 'ask')], agentRules: [agentRule('category', 'calendar', 'handoff')] }))
      .toMatchObject({ decision: 'handoff', source: 'custom_rule' });
    expect(resolve({ tool: 'calendar_create_event', args: EVENT, agentRules: [agentRule('tool', 'x_post', 'ask')] }))
      .toMatchObject({ decision: 'allow', source: 'builtin' });
  });

  it('custom agent rules go through the owner-rule parser (understood → deterministic match)', () => {
    const r = resolve({ tool: 'gmail_send_email', args: { to: 'bob@other.com', subject: 's', body: 'b' }, agentRules: [agentRule('custom', 'ask before emailing anyone outside acme.com', 'ask')] });
    expect(r.decision).toBe('ask');
    expect(r.triggeredBy).toContain('"ask before emailing anyone outside acme.com"');
    expect(resolve({ tool: 'gmail_send_email', args: { to: 'ann@acme.com', subject: 's', body: 'b' }, agentRules: [agentRule('custom', 'ask before emailing anyone outside acme.com', 'ask')] }).decision).toBe('allow');
  });
});

describe('the gate: agent rules beside the owner\'s, and the unattended posture', () => {
  let userRules: PolicyRule[] = [];
  let agent: { name: string; rules: NamedAgentRule[] } | null = null;
  const loadRules = jest.fn(async () => ({ isChild: false, rules: userRules }));
  const loadPolicy = jest.fn(async () => ({}));
  const loadAgentRules = jest.fn(async () => agent);
  const utilityChat = jest.fn(async (_m: any, opts: any): Promise<string> => (opts?.jsonSchema?.name === 'publish_check' ? '{"appropriate": true, "concerns": []}' : '{"rules": []}'));
  const install = (over: Partial<ActionGateDeps> = {}) => __setActionGateDepsForTests({ loadRules, loadPolicy, loadAgentRules, utilityChat: utilityChat as any, isGhost: async () => false, ...over });
  const DOC = { title: 'Weekly digest', bodyText: 'Numbers for the week.' };

  beforeEach(() => {
    jest.clearAllMocks();
    mockConfirmations.reset();
    userRules = [];
    agent = null;
    __clearActionJudgeCacheForTests();
    install();
  });
  afterAll(() => __setActionGateDepsForTests(null));

  it('loads the agent rules for the run\'s own chat and owner', async () => {
    agent = { name: 'Inbox triage', rules: [agentRule('category', 'documents', 'ask')] };
    await evaluateActionRules(human(), 'docs_create_document', DOC, 'allow');
    expect(loadAgentRules).toHaveBeenCalledWith('agent-chat-1', 'u1');
  });

  it('no agent = the owner\'s rules exactly (a doc write executes)', async () => {
    expect(await gateIntegrationWrite(human(), 'docs_create_document', DOC)).toEqual({ args: DOC });
    expect(mockConfirmations.rows).toHaveLength(0);
  });

  it('an agent ask over the owner\'s allow stages a card on a human hand-off, naming the agent\'s rule', async () => {
    userRules = [userRule('category', 'documents', 'allow')];
    agent = { name: 'Inbox triage', rules: [agentRule('category', 'documents', 'ask')] };
    const out = await gateIntegrationWrite(human(), 'docs_create_document', DOC);
    expect('result' in out).toBe(true);
    const env = JSON.parse((out as any).result);
    expect(env).toMatchObject({ ok: false, needsConfirmation: true, rule: 'The agent "Inbox triage"\'s rule: Documents and files → Ask' });
    expect(mockConfirmations.rows[0]).toMatchObject({ origin: 'user', tool: 'docs_create_document', chatId: 'agent-chat-1', status: 'pending' });
  });

  it('an UNATTENDED run (schedule firing) whose agent rule asks becomes an inbox item — staged, origin machine, nothing executes', async () => {
    agent = { name: 'Inbox triage', rules: [agentRule('category', 'documents', 'ask')] };
    const out = await gateIntegrationWrite(machine(), 'docs_create_document', DOC);
    expect('args' in out).toBe(false);
    expect(JSON.parse((out as any).result)).toMatchObject({ needsConfirmation: true });
    expect(mockConfirmations.rows).toHaveLength(1);
    expect(mockConfirmations.rows[0]).toMatchObject({
      origin: 'machine', tool: 'docs_create_document', chatId: 'agent-chat-1', userId: 'u1', status: 'pending',
      triggeredBy: 'The agent "Inbox triage"\'s rule: Documents and files → Ask',
    });
    // The machine run itself can never confirm its own card.
    const recall = await gateIntegrationWrite(machine(), 'docs_create_document', { confirmationId: mockConfirmations.rows[0].id });
    expect(JSON.parse((recall as any).result)).toMatchObject({ reason: 'confirmation_refused' });
  });

  it('an agent hand-off rule hands the draft to the owner and executes nothing', async () => {
    agent = { name: 'Inbox triage', rules: [agentRule('tool', 'docs_create_document', 'handoff')] };
    const out = await gateIntegrationWrite(machine(), 'docs_create_document', DOC);
    expect(JSON.parse((out as any).result)).toMatchObject({ handoff: true, executed: false });
    expect(mockConfirmations.rows).toHaveLength(0);
  });

  it('an unreadable agent row degrades to the owner\'s rules (never below them), with a note', async () => {
    loadAgentRules.mockRejectedValueOnce(new Error('db blip'));
    userRules = [userRule('category', 'documents', 'ask')];
    const ev = await evaluateActionRules(human(), 'docs_create_document', DOC, 'allow');
    expect(ev.decision).toBe('ask');
    expect(ev.notes.join(' ')).toMatch(/agent rules unavailable/);
  });

  it('an agent custom rule the parser cannot read joins the judge call and fails CLOSED when the judge is down', async () => {
    agent = { name: 'Inbox triage', rules: [agentRule('custom', 'be careful with anything about the merger', 'ask')] };
    install({ utilityChat: jest.fn(async () => { throw new Error('judge down'); }) as any });
    const ev = await evaluateActionRules(human(), 'docs_create_document', DOC, 'allow');
    expect(ev.decision).toBe('ask');
    expect(ev.triggeredBy).toMatch(/^The agent "Inbox triage"'s rule: "be careful with anything about the merger" — Digby could not check this rule/);
  });

  it('injected deps without an agent loader see no agent (bare test graphs never load the prisma chain)', async () => {
    __setActionGateDepsForTests({ loadRules, loadPolicy, utilityChat: utilityChat as any, isGhost: async () => false });
    userRules = [userRule('category', 'documents', 'allow')];
    expect((await evaluateActionRules(human(), 'docs_create_document', DOC, 'allow')).decision).toBe('allow');
  });
});
