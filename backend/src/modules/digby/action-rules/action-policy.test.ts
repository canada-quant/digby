/**
 * SUP-1 — the decision resolver (action-policy.ts), as a MATRIX.
 *
 * Pins:
 *  - NO-RULES PARITY: with no rule, every category × built-in × run kind
 *    resolves to the built-in decision with source 'builtin' (today's
 *    behaviour, byte-for-byte);
 *  - a built-in REFUSAL ('deny') is final — no rule, floor or check moves it;
 *  - the NEVER-AUTO-APPROVABLE list: payments, delete, public_share and
 *    account_security never resolve to allow, whatever the rule says;
 *  - ALLOW is clamped by the instance (allowRules:false, a floor), a kid
 *    account, a machine-triggered run and the coding permission mode (Ask /
 *    Plan) — each of those keeps the built-in decision;
 *  - ask / hand-off rules TIGHTEN on every run kind (machine runs follow the
 *    same rules); an equal rule still OWNS the decision (source !== builtin);
 *  - the tool rule beats the category rule;
 *  - CUSTOM rules only tighten (never lower an ask to allow, never lower a
 *    hand-off to ask) and are ignored for kids;
 *  - a CONTENT-CHECK finding forces at least ask, even over a user's allow;
 *  - the admin floor raises the decision and owns it.
 */

import { ACTION_CATEGORIES, ACTION_CATEGORY_IDS, NEVER_AUTO_APPROVABLE_CATEGORIES, type ActionCategory } from './action-categories';
import { resolveActionDecision, allowBlockedReason, type PolicyRule, type ResolveInput } from './action-policy';

const rule = (scope: PolicyRule['scope'], match: string, decision: PolicyRule['decision'], id = `${scope}:${match}`): PolicyRule => ({ id, scope, match, decision });

const base = (over: Partial<ResolveInput> = {}): ResolveInput => ({
  tool: 'gmail_send_email',
  category: 'email_send',
  builtin: 'allow',
  rules: [],
  machineTriggered: false,
  ...over,
});

describe('no-rules parity — every category, built-in and run kind resolves to the built-in', () => {
  const builtins = ['allow', 'ask', 'handoff', 'deny'] as const;
  for (const category of ACTION_CATEGORY_IDS) {
    for (const builtin of builtins) {
      for (const machineTriggered of [false, true]) {
        for (const permissionMode of [undefined, 'auto', 'ask', 'plan']) {
          it(`${category} · builtin ${builtin} · ${machineTriggered ? 'machine' : 'human'} · mode ${permissionMode ?? 'chat'}`, () => {
            const r = resolveActionDecision(base({ category, tool: `t_${category}`, builtin, machineTriggered, permissionMode }));
            expect(r.decision).toBe(builtin);
            expect(r.source).toBe('builtin');
            expect(r.triggeredBy).toBeUndefined();
          });
        }
      }
    }
  }

  it('an empty instance policy and a non-matching rule are still parity', () => {
    const r = resolveActionDecision(base({ instance: {}, rules: [rule('category', 'schedules', 'handoff')] }));
    expect(r).toMatchObject({ decision: 'allow', source: 'builtin' });
  });
});

describe('a built-in refusal is final', () => {
  it.each([
    ['allow rule', [rule('category', 'email_send', 'allow')]],
    ['ask rule', [rule('category', 'email_send', 'ask')]],
    ['hand-off rule', [rule('category', 'email_send', 'handoff')]],
    ['custom rule', [rule('custom', 'show me drafts before sending', 'handoff')]],
  ])('deny stays deny under a %s, a floor and a content finding', (_l, rules) => {
    const r = resolveActionDecision(base({
      builtin: 'deny', rules: rules as PolicyRule[], machineTriggered: true,
      instance: { floors: { email_send: 'handoff' } },
      customHits: [{ rule: rules[0] as PolicyRule, why: 'matched' }],
      contentFindings: ['a phone number'],
    }));
    expect(r.decision).toBe('deny');
    expect(r.source).toBe('builtin');
  });
});

describe('the never-auto-approvable list', () => {
  it('is exactly payments, delete, public_share and account_security', () => {
    expect([...NEVER_AUTO_APPROVABLE_CATEGORIES].sort()).toEqual(['account_security', 'delete', 'payments', 'public_share']);
  });

  it('no never-auto-approvable category OFFERS allow, and every other category does', () => {
    for (const c of ACTION_CATEGORIES) {
      expect(c.neverAutoApprovable).toBe(NEVER_AUTO_APPROVABLE_CATEGORIES.has(c.id));
      expect(c.decisions.includes('allow')).toBe(!c.neverAutoApprovable);
    }
  });

  for (const category of NEVER_AUTO_APPROVABLE_CATEGORIES) {
    it(`${category}: an allow rule (tool or category) never resolves to allow, on the friendliest run`, () => {
      for (const builtin of ['ask', 'handoff'] as const) {
        const viaCategory = resolveActionDecision(base({ category, tool: 'x', builtin, rules: [rule('category', category, 'allow')], permissionMode: 'auto', instance: { allowRules: true } }));
        expect(viaCategory.decision).toBe(builtin);
        expect(viaCategory.notes.join(' ')).toMatch(/never auto-approves/);
        const viaTool = resolveActionDecision(base({ category, tool: 'x', builtin, rules: [rule('tool', 'x', 'allow')] }));
        expect(viaTool.decision).toBe(builtin);
      }
    });
  }
});

describe('allow — lowers a card to no card only when nothing forbids it', () => {
  const allowSchedules = [rule('category', 'schedules', 'allow')];
  const s = (over: Partial<ResolveInput> = {}) => base({ category: 'schedules', tool: 'schedule_message', builtin: 'ask', rules: allowSchedules, ...over });

  it('a human turn in chat (or Auto coding) → allow, owned by the rule', () => {
    for (const permissionMode of [undefined, 'auto']) {
      const r = resolveActionDecision(s({ permissionMode }));
      expect(r).toMatchObject({ decision: 'allow', source: 'user_rule', rule: allowSchedules[0] });
    }
  });

  it.each([
    ['a machine-triggered run (schedules follow the built-in rule)', { machineTriggered: true }, /scheduled and automatic runs/],
    ['a kid account', { isChild: true }, /child/],
    ['the coding session in Ask mode', { permissionMode: 'ask' }, /Ask mode/],
    ['the coding session in Plan mode', { permissionMode: 'plan' }, /Plan mode/],
    ['an instance that turned Allow rules off', { instance: { allowRules: false } }, /turned off Allow rules/],
    ['an admin floor on the category', { instance: { floors: { schedules: 'ask' } } }, /requires at least Ask/],
  ])('is NOT applied on %s', (_l, over, note) => {
    const r = resolveActionDecision(s(over as Partial<ResolveInput>));
    expect(r.decision).toBe('ask');
    expect(r.source === 'builtin' || r.source === 'instance').toBe(true);
    if ((over as any).isChild) expect(r.notes.join(' ')).toMatch(/child account/);
    else expect(r.notes.join(' ')).toMatch(note);
  });

  it('allowBlockedReason (the UI listing) agrees with the resolver', () => {
    expect(allowBlockedReason({ category: 'schedules' })).toBeNull();
    expect(allowBlockedReason({ category: 'payments' })).toMatch(/never auto-approves/);
    expect(allowBlockedReason({ category: 'schedules', instance: { allowRules: false } })).toMatch(/admin/);
    expect(allowBlockedReason({ category: 'schedules', machineTriggered: true })).toMatch(/own turns/);
  });

  it('an allow rule over a built-in allow changes nothing (source stays builtin)', () => {
    const r = resolveActionDecision(base({ rules: [rule('category', 'email_send', 'allow')] }));
    expect(r).toMatchObject({ decision: 'allow', source: 'builtin' });
  });
});

describe('ask / hand-off — tighten on every run kind', () => {
  for (const machineTriggered of [false, true]) {
    for (const permissionMode of [undefined, 'auto', 'ask']) {
      it(`${machineTriggered ? 'machine' : 'human'} · ${permissionMode ?? 'chat'}: ask raises allow, hand-off raises ask`, () => {
        const ask = resolveActionDecision(base({ category: 'documents', tool: 'docs_create_document', rules: [rule('category', 'documents', 'ask')], machineTriggered, permissionMode }));
        expect(ask).toMatchObject({ decision: 'ask', source: 'user_rule' });
        expect(ask.triggeredBy).toMatch(/Documents and files → Ask/);
        const ho = resolveActionDecision(base({ category: 'schedules', tool: 'schedule_message', builtin: 'ask', rules: [rule('category', 'schedules', 'handoff')], machineTriggered, permissionMode }));
        expect(ho).toMatchObject({ decision: 'handoff', source: 'user_rule' });
      });
    }
  }

  it('an equal rule still owns the decision (a card the built-in gate might waive)', () => {
    const r = resolveActionDecision(base({ category: 'agent_messages', tool: 'send_chat_message', builtin: 'ask', rules: [rule('category', 'agent_messages', 'ask')] }));
    expect(r).toMatchObject({ decision: 'ask', source: 'user_rule' });
  });

  it('a rule never loosens: ask under a built-in hand-off stays hand-off', () => {
    const r = resolveActionDecision(base({ builtin: 'handoff', rules: [rule('category', 'email_send', 'ask')] }));
    expect(r).toMatchObject({ decision: 'handoff', source: 'builtin' });
  });

  it('the tool rule beats the category rule (both directions)', () => {
    const r1 = resolveActionDecision(base({ category: 'public_post', tool: 'x_post', rules: [rule('category', 'public_post', 'ask'), rule('tool', 'x_post', 'handoff')] }));
    expect(r1).toMatchObject({ decision: 'handoff', rule: { scope: 'tool' } });
    const r2 = resolveActionDecision(base({ category: 'schedules', tool: 'schedule_message', builtin: 'ask', rules: [rule('category', 'schedules', 'handoff'), rule('tool', 'schedule_message', 'allow')] }));
    expect(r2).toMatchObject({ decision: 'allow', rule: { scope: 'tool' } });
  });

  it('a kid account ignores every rule (kids cannot manage rules)', () => {
    const r = resolveActionDecision(base({ isChild: true, rules: [rule('category', 'email_send', 'handoff')], customHits: [{ rule: rule('custom', 'x', 'handoff'), why: 'matched' }] }));
    expect(r).toMatchObject({ decision: 'allow', source: 'builtin' });
  });
});

describe('custom rules — only ever tighten', () => {
  const custom = (decision: 'ask' | 'handoff') => rule('custom', 'show me drafts before sending', decision);

  it('a matching ask rule raises allow to ask and names the rule', () => {
    const c = custom('ask');
    const r = resolveActionDecision(base({ rules: [c], customHits: [{ rule: c, why: 'matched' }] }));
    expect(r).toMatchObject({ decision: 'ask', source: 'custom_rule', rule: c });
    expect(r.triggeredBy).toContain('"show me drafts before sending"');
  });

  it('cannot lower: an ask custom rule under a user hand-off stays hand-off (the stricter rule owns it)', () => {
    const c = custom('ask');
    const r = resolveActionDecision(base({ rules: [rule('category', 'email_send', 'handoff'), c], customHits: [{ rule: c, why: 'matched' }] }));
    expect(r).toMatchObject({ decision: 'handoff', source: 'user_rule' });
  });

  it('beats a user allow: allow on schedules + a matching custom ask → ask', () => {
    const c = rule('custom', 'ask before scheduling anything', 'ask');
    const r = resolveActionDecision(base({ category: 'schedules', tool: 'schedule_message', builtin: 'ask', rules: [rule('category', 'schedules', 'allow'), c], customHits: [{ rule: c, why: 'matched' }] }));
    expect(r).toMatchObject({ decision: 'ask', source: 'custom_rule' });
  });

  it('a "custom allow" row is read as ask (the store refuses it; the resolver never trusts it)', () => {
    const c = rule('custom', 'whatever', 'allow');
    const r = resolveActionDecision(base({ rules: [c], customHits: [{ rule: c, why: 'matched' }] }));
    expect(r.decision).toBe('ask');
  });

  it('machine-triggered runs follow custom rules too', () => {
    const c = custom('handoff');
    const r = resolveActionDecision(base({ category: 'documents', tool: 'docs_create_document', machineTriggered: true, rules: [c], customHits: [{ rule: c, why: 'matched' }] }));
    expect(r.decision).toBe('handoff');
  });
});

describe('content check — a finding forces ask', () => {
  it('forces ask over the built-in allow', () => {
    const r = resolveActionDecision(base({ category: 'public_post', tool: 'x_post', contentFindings: ['looks like a credential (AWS access key)'] }));
    expect(r).toMatchObject({ decision: 'ask', source: 'content_check' });
    expect(r.triggeredBy).toMatch(/^Content check: looks like a credential/);
  });

  it('forces ask over a user ALLOW rule', () => {
    const r = resolveActionDecision(base({ category: 'public_post', tool: 'x_post', rules: [rule('category', 'public_post', 'allow')], contentFindings: ['a phone number'] }));
    expect(r.decision).toBe('ask');
  });

  it('never lowers a hand-off — the findings ride along', () => {
    const r = resolveActionDecision(base({ category: 'public_post', tool: 'x_post', rules: [rule('category', 'public_post', 'handoff')], contentFindings: ['a phone number'] }));
    expect(r.decision).toBe('handoff');
    expect(r.findings).toEqual(['a phone number']);
    expect(r.triggeredBy).toMatch(/Hand off.*Content check: a phone number/);
  });
});

describe('instance policy (admin floors)', () => {
  it('raises the built-in and owns it; a user ask rule cannot lower a hand-off floor', () => {
    const r = resolveActionDecision(base({ instance: { floors: { email_send: 'handoff' } }, rules: [rule('category', 'email_send', 'ask')] }));
    expect(r).toMatchObject({ decision: 'handoff', source: 'instance' });
    expect(r.triggeredBy).toMatch(/admin's policy/);
  });

  it('a floor on a different category changes nothing', () => {
    const r = resolveActionDecision(base({ instance: { floors: { payments: 'handoff' } as Partial<Record<ActionCategory, 'ask' | 'handoff'>> } }));
    expect(r).toMatchObject({ decision: 'allow', source: 'builtin' });
  });
});

describe('saved_logins — Allow is the one rule that reaches an unattended run', () => {
  const s = (over: Partial<ResolveInput> = {}) => base({ category: 'saved_logins', tool: 'browser.saved_login_reuse', builtin: 'ask', rules: [rule('category', 'saved_logins', 'allow')], ...over });

  it('an Allow rule lowers the card on a person\'s turn AND on a machine-triggered run', () => {
    for (const machineTriggered of [false, true]) {
      expect(resolveActionDecision(s({ machineTriggered }))).toMatchObject({ decision: 'allow', source: 'user_rule' });
    }
    expect(allowBlockedReason({ category: 'saved_logins', machineTriggered: true })).toBeNull();
  });

  it('the instance floor, the instance switch and a kid account still win on every run kind', () => {
    for (const machineTriggered of [false, true]) {
      expect(resolveActionDecision(s({ machineTriggered, instance: { floors: { saved_logins: 'ask' } } }))).toMatchObject({ decision: 'ask', source: 'instance' });
      expect(resolveActionDecision(s({ machineTriggered, instance: { floors: { saved_logins: 'handoff' } } }))).toMatchObject({ decision: 'handoff', source: 'instance' });
      expect(resolveActionDecision(s({ machineTriggered, instance: { allowRules: false } }))).toMatchObject({ decision: 'ask', source: 'builtin' });
      expect(resolveActionDecision(s({ machineTriggered, isChild: true }))).toMatchObject({ decision: 'ask', source: 'builtin' });
    }
  });

  it('a custom (or agent) rule still tightens an Allow back to a card', () => {
    const c = rule('custom', 'ask before signing in to my bank', 'ask');
    const r = resolveActionDecision(s({ machineTriggered: true, rules: [rule('category', 'saved_logins', 'allow'), c], customHits: [{ rule: c, why: 'matched' }] }));
    expect(r).toMatchObject({ decision: 'ask', source: 'custom_rule' });
  });

  it('every other category keeps the machine-run clamp (the exception is not general)', () => {
    for (const category of ACTION_CATEGORY_IDS) {
      if (category === 'saved_logins' || NEVER_AUTO_APPROVABLE_CATEGORIES.has(category)) continue;
      const r = resolveActionDecision(base({ category, tool: `t_${category}`, builtin: 'ask', rules: [rule('category', category, 'allow')], machineTriggered: true }));
      expect({ category, decision: r.decision }).toEqual({ category, decision: 'ask' });
    }
  });
});
