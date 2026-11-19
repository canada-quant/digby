/**
 * SUP-1 — custom (plain-language) rules: the deterministic parser + matcher.
 *
 * Pins the common patterns the spec names — verbs (send / post / email),
 * channels (#general), recipients (addresses, @domains, "outside acme.com") —
 * the 'unknown' answer for an unresolvable Slack channel id, the LOOSENING
 * detector (a rule can never ask Digby to ask less), and describeAction's
 * target extraction per tool.
 */

import { parseCustomRule, matchCustomRule, describeAction, interpretCustomRule } from './custom-rules';

const act = (tool: string, args: any) => describeAction(tool, args)!;

describe('parseCustomRule', () => {
  it('"show me drafts before sending" → the send categories, understood, not loosening', () => {
    const p = parseCustomRule('show me drafts before sending');
    expect(p.understood).toBe(true);
    expect(p.loosening).toBe(false);
    expect(p.categories).toEqual(expect.arrayContaining(['email_send', 'messages', 'public_post']));
    expect(p.categories).not.toContain('documents');
  });

  it('"never post to #general without asking" → the channel target, a tightening rule', () => {
    const p = parseCustomRule('never post to #general without asking');
    expect(p.targets).toEqual(['#general']);
    expect(p.categories).toContain('public_post');
    expect(p.loosening).toBe(false);
  });

  it('"ask before emailing anyone outside acme.com" → outside-domain condition', () => {
    const p = parseCustomRule('Ask before emailing anyone outside acme.com');
    expect(p.outsideDomains).toEqual(['acme.com']);
    expect(p.categories).toContain('email_send');
  });

  it('addresses and @domains become targets', () => {
    const p = parseCustomRule('hand off anything to boss@corp.io or @press.example.org');
    expect(p.targets).toEqual(expect.arrayContaining(['boss@corp.io', '@press.example.org']));
  });

  it.each([
    "don't ask me before creating docs",
    'no need to confirm when scheduling',
    'never ask before sending email',
    'auto-approve calendar invites',
  ])('flags a request to ask LESS as loosening: %s', (text) => {
    expect(parseCustomRule(text).loosening).toBe(true);
  });

  it('a rule with no known word or target is not understood (→ the judge)', () => {
    expect(parseCustomRule('be careful with anything about the merger').understood).toBe(false);
  });
});

describe('matchCustomRule', () => {
  const drafts = parseCustomRule('show me drafts before sending');
  const general = parseCustomRule('never post to #general without asking');
  const outside = parseCustomRule('ask before emailing anyone outside acme.com');

  it('category-only rule: applies to every call in its categories, nothing else', () => {
    expect(matchCustomRule(drafts, act('gmail_send_email', { to: 'a@b.com', subject: 's', body: 'b' }))).toBe('yes');
    expect(matchCustomRule(drafts, act('x_post', { text: 'hi' }))).toBe('yes');
    expect(matchCustomRule(drafts, act('docs_create_document', { title: 't' }))).toBe('no');
    expect(matchCustomRule(drafts, act('schedule_message', { prompt: 'p', intervalMinutes: 60 }))).toBe('no');
  });

  it('channel rule: #general by name matches, another channel does not, a DM does not', () => {
    expect(matchCustomRule(general, act('slack_post_message', { channel: '#general', text: 'x' }))).toBe('yes');
    expect(matchCustomRule(general, act('slack_post_message', { channel: 'general', text: 'x' }))).toBe('yes');
    expect(matchCustomRule(general, act('slack_post_message', { channel: '#random', text: 'x' }))).toBe('no');
    expect(matchCustomRule(general, act('slack_post_message', { channel: 'D0123ABCD', text: 'x' }))).toBe('no');
  });

  it('channel rule against an unresolvable channel ID → unknown (the caller asks to be safe)', () => {
    expect(matchCustomRule(general, act('slack_post_message', { channel: 'C0123ABCD', text: 'x' }))).toBe('unknown');
  });

  it('outside-domain rule: only when a recipient is external (subdomains count as inside)', () => {
    expect(matchCustomRule(outside, act('gmail_send_email', { to: 'ann@acme.com', subject: 's', body: 'b' }))).toBe('no');
    expect(matchCustomRule(outside, act('gmail_send_email', { to: 'ann@eu.acme.com', subject: 's', body: 'b' }))).toBe('no');
    expect(matchCustomRule(outside, act('gmail_send_email', { to: 'ann@acme.com', cc: 'x@other.io', subject: 's', body: 'b' }))).toBe('yes');
    // "emailing" names the category: a calendar invite is not covered…
    expect(matchCustomRule(outside, act('calendar_create_event', { summary: 'm', start: 's', end: 'e', attendees: ['z@gmail.com'] }))).toBe('no');
    // …while a verb-less "outside" rule covers every recipient-bearing action.
    const anyone = parseCustomRule('check with me before involving anyone outside acme.com');
    expect(matchCustomRule(anyone, act('calendar_create_event', { summary: 'm', start: 's', end: 'e', attendees: ['z@gmail.com'] }))).toBe('yes');
  });

  it('a loosening rule never matches', () => {
    expect(matchCustomRule(parseCustomRule("don't ask me before sending email"), act('gmail_send_email', { to: 'a@b.com' }))).toBe('no');
  });
});

describe('describeAction', () => {
  it('collects email recipients (to / cc / bcc), subject and body', () => {
    const a = act('gmail_send_email', { to: 'A@x.com, b@y.com', cc: 'c@z.com', bcc: 'd@w.com', subject: 'Hi', body: 'Body' });
    expect(a).toMatchObject({ category: 'email_send', subject: 'Hi', text: 'Body' });
    expect(a.targets).toEqual(['a@x.com', 'b@y.com', 'c@z.com', 'd@w.com']);
  });

  it('a Slack DM id is a direct message, a channel is a public post', () => {
    expect(act('slack_post_message', { channel: 'D0123ABCD', text: 'x' }).category).toBe('messages');
    expect(act('slack_post_message', { channel: '#eng', text: 'x' }).category).toBe('public_post');
  });

  it('unknown tools are not rule-governed', () => {
    expect(describeAction('read_file', { path: 'x' })).toBeNull();
  });
});

describe('interpretCustomRule (the Approvals tab line)', () => {
  it('names the categories and targets it matched', () => {
    expect(interpretCustomRule('never post to #general without asking').summary).toMatch(/#general/);
  });
  it('says the judge checks rules it cannot read', () => {
    expect(interpretCustomRule('be careful with the merger')).toMatchObject({ understood: false, loosening: false });
  });
  it('explains that loosening rules never apply', () => {
    expect(interpretCustomRule("don't ask before creating docs")).toMatchObject({ loosening: true });
  });
});
