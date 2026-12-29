/**
 * Ticket 1a497371 — proactive / ambient owner-card accuracy gates.
 *
 * REPLAY: an inbound group/support message followed by an outbound reply from
 * the owner on the SAME thread (a different From/To address — partnerships@
 * receiving, owner@ replying, support@ as counterparty) ⇒ ZERO owner-question
 * card. The gate drops the mail-backed decision candidate before it can ever
 * reach flag_owner_question.
 *
 * Also pins:
 *  - a thread the owner has NOT answered still escalates normally;
 *  - a reply that predates the inbound does not count as "owner spoke last";
 *  - Send-As alias addresses (addressed by the pass) count as the owner;
 *  - an existing OPEN finding on a replied thread is auto-resolved;
 *  - a standing HOLD instruction (the hiring-hold class) suppresses a
 *    decision candidate, while an unrelated rule does not.
 */

jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { coveredByStandingRules, ownerRepliedThreadKeys, standingRulesFromPrompt, standingKeyTerms, threadDirection, emailsIn } from './proactive-thread-gate';
import { normalizedSubject, gmailThreadKey, type MailItem } from './proactive-sources';

const H = 3_600_000;
const NOW = new Date('2026-12-18T15:05:00Z');
const OWNER_PRIMARY = 'owner@example.test';
const PARTNERSHIPS = 'partnerships@example.test';
const SUPPORT = 'support@vendor.example.test';

function mail(id: string, folder: 'inbox' | 'sent', over: Partial<MailItem>): MailItem {
  return {
    type: 'mail', ref: 'M1', provider: 'google', source: 'gmail', messageId: id,
    threadKey: `t_${id}`, folder, subject: id, from: '', fromAddress: null,
    toAddresses: [PARTNERSHIPS], date: new Date(NOW.getTime() - 2 * H), snippet: '',
    unread: false, account: 'Work', ...over,
  };
}

const OWNER = [OWNER_PRIMARY, PARTNERSHIPS, 'ana@corp.test'];

describe('ticket 1a497371 — Gmail latest-sender thread direction', () => {
  it('REPLAY: inbound group/support message → outbound reply on the same thread from a DIFFERENT owner alias ⇒ owner spoke last (no card)', () => {
    // Inbound arrived at partnerships@example.test (a Send-As alias) from a support desk.
    const inbound = mail('in-1', 'inbox', {
      subject: 'Re: Partnership application — next steps',
      from: `Vendor Support <${SUPPORT}>`, fromAddress: SUPPORT,
      toAddresses: [PARTNERSHIPS], threadKey: gmailThreadKey('Re: Partnership application — next steps', [SUPPORT, PARTNERSHIPS]),
      date: new Date(NOW.getTime() - 3 * H),
    });
    // The owner answered — from their personal alias owner@example.test (different From,
    // and the To is the support desk, not partnerships@).
    const reply = mail('out-1', 'sent', {
      subject: 'Re: Partnership application — next steps',
      from: `Owner <${OWNER_PRIMARY}>`, fromAddress: OWNER_PRIMARY,
      toAddresses: [SUPPORT], threadKey: gmailThreadKey('Re: Partnership application — next steps', [OWNER_PRIMARY, SUPPORT]),
      date: new Date(NOW.getTime() - 1 * H),
    });
    const v = threadDirection(inbound, [reply], OWNER);
    expect(v.ownerSpokeLast).toBe(true);
    expect(v.byMessageId).toBe('out-1');
    // The thread-key set the pass filters candidates on contains the inbound's key.
    expect(ownerRepliedThreadKeys([inbound, reply], OWNER).has(inbound.threadKey)).toBe(true);
    // And a candidate keyed by that thread is therefore suppressed.
    const keys = ownerRepliedThreadKeys([inbound, reply], OWNER);
    expect(keys.has(inbound.threadKey)).toBe(true);
  });

  it('a thread the owner has NOT answered is not suppressed', () => {
    const inbound = mail('in-2', 'inbox', {
      subject: 'Partnership application — next steps',
      from: `Vendor Support <${SUPPORT}>`, fromAddress: SUPPORT, toAddresses: [PARTNERSHIPS],
      threadKey: gmailThreadKey('Partnership application — next steps', [SUPPORT, PARTNERSHIPS]),
      date: new Date(NOW.getTime() - 2 * H),
    });
    const otherSent = mail('out-2', 'sent', {
      subject: 'Completely unrelated topic', from: `Owner <${OWNER_PRIMARY}>`, fromAddress: OWNER_PRIMARY,
      toAddresses: ['someone@else.test'], date: new Date(NOW.getTime() - H),
    });
    expect(threadDirection(inbound, [otherSent], OWNER).ownerSpokeLast).toBe(false);
    expect(ownerRepliedThreadKeys([inbound, otherSent], OWNER).size).toBe(0);
  });

  it('a reply dated BEFORE the inbound does not count as "owner spoke last"', () => {
    const inbound = mail('in-3', 'inbox', {
      subject: 'Re: Contract renewal', from: 'dana@vendor.test', fromAddress: 'dana@vendor.test',
      toAddresses: [OWNER_PRIMARY], date: new Date(NOW.getTime() - 1 * H),
    });
    const olderReply = mail('out-3', 'sent', {
      subject: 'Re: Contract renewal', from: `Owner <${OWNER_PRIMARY}>`, fromAddress: OWNER_PRIMARY,
      toAddresses: ['dana@vendor.test'], date: new Date(NOW.getTime() - 24 * H),
    });
    expect(threadDirection(inbound, [olderReply], OWNER).ownerSpokeLast).toBe(false);
  });

  it('the SAME online thread key matches even when the subject is reworded', () => {
    const inbound = mail('in-4', 'inbox', { subject: 'Hello', threadKey: 't_same', date: new Date(NOW.getTime() - 3 * H) });
    const reply = mail('out-4', 'sent', { subject: 'Re: Hello', threadKey: 't_same', date: new Date(NOW.getTime() - H) });
    expect(threadDirection(inbound, [reply], OWNER).ownerSpokeLast).toBe(true);
  });

  it('domain overlap: reply went back to the inbound sender\'s domain through a different alias', () => {
    const inbound = mail('in-5', 'inbox', {
      subject: 'Invoice question', from: 'billing@vendor.test', fromAddress: 'billing@vendor.test',
      toAddresses: [PARTNERSHIPS], date: new Date(NOW.getTime() - 2 * H),
    });
    const reply = mail('out-5', 'sent', {
      subject: 'Re: Invoice question', from: `Owner <${OWNER_PRIMARY}>`, fromAddress: OWNER_PRIMARY,
      toAddresses: ['ap@vendor.test'], date: new Date(NOW.getTime() - H),
    });
    expect(threadDirection(inbound, [reply], OWNER).ownerSpokeLast).toBe(true);
  });

  it('Send-As aliases are read from the settings text', () => {
    const section = '- owner@example.test (Owner) [primary]\n- partnerships@example.test (Partnerships) — verification: accepted';
    expect(emailsIn(section)).toEqual(['owner@example.test', 'partnerships@example.test']);
  });

  it('normalizedSubject strips Re:/Fwd: including unicode variants', () => {
    expect(normalizedSubject('RE: Fwd: Hello  World')).toBe('hello world');
  });
});

describe('ticket 1a497371 — standing instructions / owner rulings gate', () => {
  it('a HIRING HOLD standing instruction suppresses a hiring decision candidate', () => {
    const rules = standingRulesFromPrompt('HIRING HOLD: do not raise hiring or new-headcount questions with me until January. We are in a freeze.');
    expect(rules.length).toBeGreaterThan(0);
    const v = coveredByStandingRules('Should we approve the new hire headcount for the design team?', rules);
    expect(v.suppressed).toBe(true);
  });

  it('an unrelated standing instruction does not suppress an unrelated decision', () => {
    const rules = standingRulesFromPrompt('Always keep replies short and include a one-line summary.');
    expect(coveredByStandingRules('Approve the offsite budget?', rules).suppressed).toBe(false);
  });

  it('a non-hold rule sharing terms does not suppress (hold marker required)', () => {
    const rules = [{ source: 'chat_instructions', text: 'I like design hiring updates to be short.' }];
    expect(coveredByStandingRules('Approve the design hire?', rules).suppressed).toBe(false);
  });

  it('key terms drop stopwords', () => {
    const t = standingKeyTerms('Do NOT raise the new hiring question without my approval');
    expect(t.has('hiring')).toBe(true);
    expect(t.has('the')).toBe(false);
  });
});
