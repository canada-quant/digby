/**
 * SUP-1 — the public-post content check and the custom-rule judge.
 *
 * Pins:
 *  - the deterministic half finds credentials (the shared secret scanner),
 *    Luhn-valid card numbers, SSNs, mod-97-valid IBANs and phone numbers —
 *    and stays quiet on ordinary text (no false card on a clean post);
 *  - the judge adds "review:" findings when it says the post is not
 *    appropriate, is SKIPPED on a ghost run (no second model sees the
 *    content), and FAILS OPEN (an outage adds nothing; the deterministic
 *    findings still stand);
 *  - the custom-rule judge answers per rule id, returns null on a ghost run
 *    or an outage (the gate then fails those rules CLOSED).
 */

import { scanPublicContent, checkPublicContent, judgeCustomRules, actionForJudge } from './content-check';
import { describeAction } from './custom-rules';

describe('scanPublicContent (deterministic)', () => {
  it('is silent on an ordinary post', () => {
    expect(scanPublicContent('Shipping the new release today — thanks to everyone who tested it! v2.3.1 is out.')).toEqual([]);
  });

  it('finds a credential', () => {
    const f = scanPublicContent('deploy key: AKIAIOSFODNN7EXAMPLE do not share');
    expect(f.some((x) => /credential/.test(x))).toBe(true);
  });

  it('finds a Luhn-valid card number but not a random 16-digit number', () => {
    expect(scanPublicContent('card 4111 1111 1111 1111 exp 12/30')).toContain('a payment card number');
    expect(scanPublicContent('order 1234 5678 9012 3456')).not.toContain('a payment card number');
  });

  it('finds an SSN, an IBAN and a phone number', () => {
    expect(scanPublicContent('my ssn is 123-45-6789')).toContain('a social security number');
    expect(scanPublicContent('wire to GB82 WEST 1234 5698 7654 32')).toContain('a bank account number (IBAN)');
    expect(scanPublicContent('call me at (415) 555-0132 tonight')).toContain('a phone number');
  });
});

describe('checkPublicContent (deterministic + judge)', () => {
  it('adds the judge concerns when it says not appropriate', async () => {
    const chat = jest.fn(async () => JSON.stringify({ appropriate: false, concerns: ['names a private person\'s home address'] }));
    const r = await checkPublicContent('Visit Jane at 12 Elm St', { utilityChat: chat });
    expect(r.judged).toBe(true);
    expect(r.findings).toEqual(["review: names a private person's home address"]);
    expect(chat).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ jsonSchema: expect.objectContaining({ name: 'publish_check' }) }));
  });

  it('a clean verdict adds nothing', async () => {
    const r = await checkPublicContent('hello world', { utilityChat: async () => '{"appropriate": true, "concerns": []}' });
    expect(r).toEqual({ findings: [], judged: true });
  });

  it('is SKIPPED on a ghost run — the content never reaches a second model', async () => {
    const chat = jest.fn(async () => '{"appropriate": false, "concerns": ["x"]}');
    const r = await checkPublicContent('call (415) 555-0132', { ghost: true, utilityChat: chat });
    expect(chat).not.toHaveBeenCalled();
    expect(r).toEqual({ findings: ['a phone number'], judged: false });
  });

  it('fails OPEN on an outage or garbage — the deterministic findings stand', async () => {
    const down = await checkPublicContent('card 4111111111111111', { utilityChat: async () => { throw new Error('down'); } });
    expect(down).toEqual({ findings: ['a payment card number'], judged: false });
    const garbage = await checkPublicContent('hello', { utilityChat: async () => 'I think it is fine' });
    expect(garbage).toEqual({ findings: [], judged: false });
  });
});

describe('judgeCustomRules', () => {
  const action = describeAction('gmail_send_email', { to: 'cfo@acme.com', subject: 'Merger', body: 'Draft terms attached' })!;

  it('returns the per-rule verdicts', async () => {
    const chat = jest.fn(async () => JSON.stringify({ rules: [{ id: 'r1', applies: true }, { id: 'r2', applies: false }] }));
    const v = await judgeCustomRules([{ id: 'r1', text: 'careful with the merger' }, { id: 'r2', text: 'about the picnic' }], action, { utilityChat: chat });
    expect(v).toEqual(new Map([['r1', true], ['r2', false]]));
    const [messages] = (chat.mock.calls[0] as unknown) as [Array<{ content: string }>];
    expect(messages[1].content).toContain(actionForJudge(action));
  });

  it('null on a ghost run (no call) and on an outage', async () => {
    const chat = jest.fn(async () => '{}');
    expect(await judgeCustomRules([{ id: 'r1', text: 'x' }], action, { ghost: true, utilityChat: chat })).toBeNull();
    expect(chat).not.toHaveBeenCalled();
    expect(await judgeCustomRules([{ id: 'r1', text: 'x' }], action, { utilityChat: async () => { throw new Error('x'); } })).toBeNull();
  });

  it('no rules → an empty map without a call', async () => {
    const chat = jest.fn();
    expect(await judgeCustomRules([], action, { utilityChat: chat as any })).toEqual(new Map());
    expect(chat).not.toHaveBeenCalled();
  });
});
