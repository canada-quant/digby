/**
 * SUP-1 × AGT-4 — the saved-login reuse decision (credential-flow.ts
 * savedLoginReuseDecision) over the REAL rule gate (action-gate
 * evaluateActionRules → the resolver), with the rule store, the instance policy
 * and the named-agent rules injected, and the per-site standing approval
 * ("Always for this site") a mock.
 *
 * Pins:
 *  - NO RULE = TODAY on a person's turn: a standing approval skips the card,
 *    none asks;
 *  - RULE PRECEDENCE: a rule is read before any standing approval — Ask asks
 *    even where "Always for this site" exists (the standing approval is never
 *    read), Hand off hands the sign-in over, Allow signs in without a card; a
 *    tool-scope rule, a custom rule and an agent rule speak the same way; an
 *    admin floor outranks the standing approval too;
 *  - MACHINE-RUN POSTURE: an unattended run never uses a standing approval
 *    (it asks), and signs in without a card only under an Allow rule — which the
 *    admin can still turn off (allowRules:false, a floor);
 *  - a kid account's rules never apply (today's behaviour), and an unreadable
 *    rule store degrades to today's behaviour, never below it.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));

import { savedLoginReuseDecision } from './credential-flow';
import { __setActionGateDepsForTests } from '../action-rules/action-gate';
import type { InstancePolicy, PolicyRule } from '../action-rules/action-policy';
import type { NamedAgentRule } from '../named-agents/named-agent-rules';

const USER = 'user-sl';
const CHAT = 'chat-sl';
const ORIGIN = 'https://bank.example';
const r = (scope: PolicyRule['scope'], match: string, decision: PolicyRule['decision']): PolicyRule => ({ id: `${scope}-${match}`, scope, match, decision });

let rules: PolicyRule[] = [];
let policy: InstancePolicy = {};
let isChild = false;
let agent: { name: string; rules: NamedAgentRule[] } | null = null;
let storeDown = false;
const standing = jest.fn(async (_u: string, _id: string) => false);

beforeEach(() => {
  rules = [];
  policy = {};
  isChild = false;
  agent = null;
  storeDown = false;
  standing.mockReset();
  standing.mockResolvedValue(false);
  __setActionGateDepsForTests({
    loadRules: async () => { if (storeDown) throw new Error('db down'); return { isChild, rules: isChild ? [] : rules }; },
    loadPolicy: async () => policy,
    loadAgentRules: async () => agent,
    utilityChat: async () => '{"applies": false}',
    isGhost: async () => false,
  });
});
afterAll(() => __setActionGateDepsForTests(null));

const decide = (unattended = false) => savedLoginReuseDecision({ userId: USER, chatId: CHAT, savedLoginId: 'sl_1', origin: ORIGIN, unattended }, standing);

describe('no rule — today’s behaviour on a person’s turn', () => {
  it('"Always for this site" skips the card; without it the run asks (no rule named)', async () => {
    standing.mockResolvedValue(true);
    expect(await decide()).toEqual({ mode: 'use', why: 'standing' });
    expect(standing).toHaveBeenCalledWith(USER, 'sl_1');
    standing.mockResolvedValue(false);
    expect(await decide()).toEqual({ mode: 'ask' });
  });

  it('a standing-approval read that throws asks (fail closed)', async () => {
    standing.mockRejectedValue(new Error('boom'));
    expect(await decide()).toEqual({ mode: 'ask' });
  });

  it('a rule for another category changes nothing', async () => {
    rules = [r('category', 'email_send', 'handoff')];
    standing.mockResolvedValue(true);
    expect(await decide()).toEqual({ mode: 'use', why: 'standing' });
  });
});

describe('rule precedence — the rule is read before any standing approval', () => {
  beforeEach(() => standing.mockResolvedValue(true));

  it('Ask: a card every time, even with "Always for this site" (the standing approval is never read)', async () => {
    rules = [r('category', 'saved_logins', 'ask')];
    expect(await decide()).toEqual({ mode: 'ask', triggeredBy: 'Your rule: Signing in with saved logins → Ask' });
    expect(standing).not.toHaveBeenCalled();
  });

  it('Hand off: the sign-in goes to the person', async () => {
    rules = [r('category', 'saved_logins', 'handoff')];
    expect(await decide()).toEqual({ mode: 'handoff', triggeredBy: 'Your rule: Signing in with saved logins → Hand off' });
    expect(standing).not.toHaveBeenCalled();
  });

  it('Allow: signs in without a card, with or without a standing approval', async () => {
    rules = [r('category', 'saved_logins', 'allow')];
    expect(await decide()).toEqual({ mode: 'use', why: 'rule' });
    standing.mockResolvedValue(false);
    expect(await decide()).toEqual({ mode: 'use', why: 'rule' });
  });

  it('a tool-scope rule on the saved-login action beats the category rule', async () => {
    rules = [r('category', 'saved_logins', 'allow'), r('tool', 'browser.saved_login_reuse', 'handoff')];
    expect((await decide()).mode).toBe('handoff');
  });

  it('a plain-language rule about signing in asks', async () => {
    rules = [r('custom', 'always ask me before signing in anywhere', 'ask')];
    const d = await decide();
    expect(d.mode).toBe('ask');
    expect((d as any).triggeredBy).toMatch(/always ask me before signing in anywhere/);
    expect(standing).not.toHaveBeenCalled();
  });

  it('a named agent’s rule tightens too (the agent cannot loosen anything)', async () => {
    agent = { name: 'Ops', rules: [{ id: 'ag1', scope: 'category', match: 'saved_logins', decision: 'handoff', note: null }] };
    expect((await decide()).mode).toBe('handoff');
  });

  it('an admin floor outranks the standing approval', async () => {
    policy = { floors: { saved_logins: 'ask' } };
    const d = await decide();
    expect(d.mode).toBe('ask');
    expect((d as any).triggeredBy).toMatch(/admin's policy/);
    policy = { floors: { saved_logins: 'handoff' } };
    expect((await decide()).mode).toBe('handoff');
  });
});

describe('machine-run posture — an unattended run never uses a saved login unless an Allow rule says so', () => {
  it('no rule: asks, even with "Always for this site" (stricter than before: the standing approval used to apply)', async () => {
    standing.mockResolvedValue(true);
    expect(await decide(true)).toEqual({ mode: 'ask' });
    expect(standing).not.toHaveBeenCalled();
  });

  it('an Allow rule signs in without a card', async () => {
    rules = [r('category', 'saved_logins', 'allow')];
    expect(await decide(true)).toEqual({ mode: 'use', why: 'rule' });
  });

  it('…unless the admin turned Allow rules off or set a floor', async () => {
    rules = [r('category', 'saved_logins', 'allow')];
    standing.mockResolvedValue(true);
    policy = { allowRules: false };
    expect(await decide(true)).toEqual({ mode: 'ask' });
    policy = { floors: { saved_logins: 'ask' } };
    expect((await decide(true)).mode).toBe('ask');
  });

  it('Ask and Hand off apply on unattended runs as on any other', async () => {
    rules = [r('category', 'saved_logins', 'ask')];
    expect((await decide(true)).mode).toBe('ask');
    rules = [r('category', 'saved_logins', 'handoff')];
    expect((await decide(true)).mode).toBe('handoff');
  });
});

describe('degrading', () => {
  it('a kid account ignores rules: today’s behaviour', async () => {
    isChild = true;
    rules = [r('category', 'saved_logins', 'handoff')];
    standing.mockResolvedValue(true);
    expect(await decide()).toEqual({ mode: 'use', why: 'standing' });
    expect(await decide(true)).toEqual({ mode: 'ask' });
  });

  it('an unreadable rule store is the built-in decision (never below today)', async () => {
    storeDown = true;
    standing.mockResolvedValue(true);
    expect(await decide()).toEqual({ mode: 'use', why: 'standing' });
    expect(await decide(true)).toEqual({ mode: 'ask' });
  });
});
