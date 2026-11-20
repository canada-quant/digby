/**
 * SUP-1 — CUSTOM (plain-language) approval rules: the cheap deterministic half.
 *
 * PURE — no I/O. A custom rule is stored as the user typed it ("show me drafts
 * before sending", "never post to #general without asking", "ask before
 * emailing anyone outside acme.com"). At decision time:
 *
 *   1. parseCustomRule reads the text for the common patterns — verbs and
 *      nouns that name action categories, #channels, email addresses,
 *      @domains, "outside <domain>" — and says whether it UNDERSTOOD the rule.
 *   2. matchCustomRule checks an understood rule against the call
 *      (describeAction's targets): 'yes' | 'no' | 'unknown' (a Slack channel
 *      ID against a #name the rule speaks of — the id cannot be resolved
 *      offline, so the caller treats it as applying: asking to be safe).
 *   3. A rule this file does NOT understand goes to the judge seat
 *      (custom-rule-judge.ts) with structured output — and when the judge is
 *      unavailable (or the run is a ghost run, whose content never goes to a
 *      second model) it is treated as applying.
 *
 * A custom rule can only make Digby MORE careful: its decision is 'ask' or
 * 'handoff' (the stored row's own decision). Text that reads like a request to
 * ask LESS ("don't ask me before creating docs") is flagged `loosening` and
 * never applies — the category controls are the only way to relax anything.
 */

import { type ActionCategory, categorizeTool, categoryDef } from './action-categories';

export interface ParsedCustomRule {
  categories: ActionCategory[];
  /** Normalized targets: '#general', 'bob@acme.com', '@acme.com', 'bob'. */
  targets: string[];
  /** "outside acme.com" → the rule applies when any recipient is NOT in one of these domains. */
  outsideDomains: string[];
  /** The parser recognized a category or a target. */
  understood: boolean;
  /** The text asks Digby to be LESS careful — such a rule never applies. */
  loosening: boolean;
}

export interface ActionDescriptor {
  tool: string;
  category: ActionCategory;
  /** Normalized: emails lowercased, '#channel' for named channels, raw ids lowercased. */
  targets: string[];
  subject?: string;
  text?: string;
}

// Category vocabulary. Order matters only for readability; a rule may name several.
const CATEGORY_WORDS: Array<{ re: RegExp; cats: ActionCategory[] }> = [
  { re: /\b(e-?mails?|e-?mailing|mails?|gmail|inbox)\b/i, cats: ['email_send'] },
  { re: /\b(send|sends|sending|sent)\b/i, cats: ['email_send', 'messages', 'public_post'] },
  { re: /\b(drafts?)\b/i, cats: ['email_send', 'messages', 'public_post'] },
  { re: /\b(messages?|messaging|texts?|texting|sms|imessages?|dms?|direct messages?)\b/i, cats: ['messages'] },
  // SUP-7: texts and calls from a Digby number.
  { re: /\b(texts?|texting|sms|text messages?)\b/i, cats: ['sms_send'] },
  { re: /\b(phone calls?|calls?|calling|phones?|dial|dialing|ring)\b/i, cats: ['phone_call'] },
  { re: /\b(slack|discord)\b/i, cats: ['messages', 'public_post'] },
  { re: /\b(post|posts|posting|tweet|tweets|tweeting|twitter|x\.com|publish|publishing|publicly)\b/i, cats: ['public_post'] },
  { re: /\b(calendar|meetings?|invites?|invitations?|events?|appointments?)\b/i, cats: ['calendar'] },
  { re: /\b(docs?|documents?|sheets?|spreadsheets?|slides?|decks?|drive|files?|folders?)\b/i, cats: ['documents'] },
  { re: /\b(asana|tasks?)\b/i, cats: ['tasks'] },
  { re: /\b(other chats?|agents?|lanes?|supervisors?|instances?)\b/i, cats: ['agent_messages'] },
  { re: /\b(schedules?|scheduling|scheduled|recurring|reminders?)\b/i, cats: ['schedules'] },
  { re: /\b(coding sessions?|coding|repos?|repositor(?:y|ies)|workspaces?)\b/i, cats: ['coding_work'] },
  { re: /\b(mcp)\b/i, cats: ['mcp_write'] },
  { re: /\b(plugins?)\b/i, cats: ['plugin_tools'] },
  { re: /\b(saved logins?|logins?|log(?:ging)?[ -]in|sign(?:ing)?[ -]in|sign-ins?|credentials?|passwords?)\b/i, cats: ['saved_logins'] },
  { re: /\b(share|shares|sharing|share links?|public links?)\b/i, cats: ['public_share'] },
  { re: /\b(delete|deletes|deleting|remove|removing|erase|erasing)\b/i, cats: ['delete'] },
  { re: /\b(pay|pays|paying|payments?|purchases?|purchasing|buy|buying|orders?|checkout|money|spend|spending|refunds?|transfers?)\b/i, cats: ['payments'] },
  { re: /\b(security|passwords?|permissions?|autonomy|webhooks?|members?|access)\b/i, cats: ['account_security'] },
];

const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;
const CHANNEL_RE = /(?:^|[\s(,])#([a-z0-9][a-z0-9._-]{0,79})/gi;
const DOMAIN_TOKEN_RE = /(?:^|[\s(,])@([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/gi;
const OUTSIDE_RE = /\b(?:outside(?: of)?|external to|not (?:at|in|from))\s+@?([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi;
// "don't ask me before …", "no need to confirm …", "stop asking …" — a request to be LESS careful.
const LOOSENING_RE = /\b(?:don'?t|do not|no need to|never|stop|without)\s+(?:ask(?:ing)?|confirm(?:ing)?|check(?:ing)?)(?:\s+(?:me|with me))?\s+(?:before|for|when|about|on)\b|\b(?:auto-?approve|skip (?:the )?(?:confirm|card|asking)|just do it|no confirmation)\b/i;

/** Parse one custom rule's text. Pure. */
export function parseCustomRule(text: string): ParsedCustomRule {
  const raw = String(text ?? '');
  const lower = raw.toLowerCase();
  const categories = new Set<ActionCategory>();
  for (const w of CATEGORY_WORDS) if (w.re.test(lower)) for (const c of w.cats) categories.add(c);
  const targets = new Set<string>();
  for (const m of lower.matchAll(EMAIL_RE)) targets.add(m[0]);
  for (const m of lower.matchAll(CHANNEL_RE)) targets.add(`#${m[1]}`);
  const outsideDomains = new Set<string>();
  for (const m of lower.matchAll(OUTSIDE_RE)) outsideDomains.add(m[1].replace(/\.$/, ''));
  for (const m of lower.matchAll(DOMAIN_TOKEN_RE)) {
    if (!outsideDomains.has(m[1])) targets.add(`@${m[1]}`);
  }
  // A #channel implies a channel post even when no verb names one.
  if ([...targets].some((t) => t.startsWith('#')) && !categories.has('public_post')) {
    categories.add('public_post');
    categories.add('messages');
  }
  // "anyone outside acme.com" implies a recipient-bearing action.
  if (outsideDomains.size && !categories.size) {
    categories.add('email_send');
    categories.add('calendar');
  }
  return {
    categories: [...categories],
    targets: [...targets],
    outsideDomains: [...outsideDomains],
    understood: categories.size > 0 || targets.size > 0 || outsideDomains.size > 0,
    loosening: LOOSENING_RE.test(lower) && !/\bwithout (?:asking|checking|confirming|my (?:ok|okay|approval|say-?so))\b/i.test(lower),
  };
}

const S = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const splitAddresses = (v: unknown): string[] => {
  const list = Array.isArray(v) ? v.map(S) : S(v).split(/[,;\s]+/);
  return list.map((x) => x.trim().toLowerCase()).filter(Boolean);
};

function normalizeChannel(ch: string): string {
  const c = ch.trim();
  if (!c) return '';
  if (c.startsWith('#')) return c.toLowerCase();
  if (/^[CGD][A-Z0-9]{6,}$/.test(c)) return c.toLowerCase(); // a Slack id — kept raw
  return `#${c.toLowerCase()}`; // a bare channel name
}

/** The call as the rules see it — category, targets, subject and text. Pure. */
export function describeAction(tool: string, args: any): ActionDescriptor | null {
  const category = categorizeTool(tool, args);
  if (!category) return null;
  const a = args && typeof args === 'object' ? args : {};
  const targets: string[] = [];
  let subject: string | undefined;
  let text: string | undefined;
  switch (tool) {
    case 'gmail_send_email':
    case 'gmail_create_draft':
    case 'send_email_as_digby':
      targets.push(...splitAddresses(a.to), ...splitAddresses(a.cc), ...splitAddresses(a.bcc));
      subject = S(a.subject) || undefined;
      text = S(a.body ?? a.text) || undefined;
      break;
    case 'calendar_create_event':
      targets.push(...splitAddresses(a.attendees));
      subject = S(a.summary) || undefined;
      text = S(a.description) || undefined;
      break;
    case 'slack_post_message': {
      const ch = normalizeChannel(S(a.channel));
      if (ch) targets.push(ch);
      text = S(a.text) || undefined;
      break;
    }
    case 'discord_send_message':
      if (S(a.channelId)) targets.push(S(a.channelId).toLowerCase());
      text = S(a.text) || undefined;
      break;
    case 'discord_send_dm':
      if (S(a.userId)) targets.push(S(a.userId).toLowerCase());
      text = S(a.text) || undefined;
      break;
    case 'imessage_send':
      if (S(a.to)) targets.push(S(a.to).trim().toLowerCase());
      text = S(a.text) || undefined;
      break;
    case 'x_post':
      text = S(a.text) || undefined;
      break;
    case 'browser.saved_login_reuse':
      // AGT-4: the site is the target. Never the username, never a secret.
      if (S(a.host)) targets.push(S(a.host).trim().toLowerCase());
      subject = S(a.host) || undefined;
      break;
    case 'send_sms':
    case 'sms_reply':
    case 'place_phone_call':
      // SUP-7: the one recipient (E.164) is the target; the text / what the call says is the text.
      if (S(a.to)) targets.push(S(a.to).replace(/[^\d+]/g, ''));
      text = S(a.text ?? a.message) || undefined;
      break;
    case 'meeting_chat_post':
      // SUP-4: the meeting (its redacted link) is the target; the answer is the text.
      if (S(a.meeting)) targets.push(S(a.meeting).toLowerCase());
      text = S(a.text) || undefined;
      break;
    // AGT-3 Microsoft 365 writes
    case 'outlook_send_mail':
    case 'outlook_create_draft':
      targets.push(...splitAddresses(a.to), ...splitAddresses(a.cc), ...splitAddresses(a.bcc));
      subject = S(a.subject) || undefined;
      text = S(a.body) || undefined;
      break;
    case 'outlook_reply':
      if (S(a.messageId)) targets.push(S(a.messageId).trim().toLowerCase());
      text = S(a.body) || undefined;
      break;
    case 'outlook_create_event':
    case 'outlook_update_event':
      targets.push(...splitAddresses(a.attendees));
      subject = S(a.subject) || undefined;
      text = S(a.body) || undefined;
      break;
    case 'teams_post_channel_message':
      if (S(a.channelId)) targets.push(S(a.channelId).trim().toLowerCase());
      text = S(a.text) || undefined;
      break;
    case 'teams_send_chat_message':
      if (S(a.chatId)) targets.push(S(a.chatId).trim().toLowerCase());
      text = S(a.text) || undefined;
      break;
    case 'onedrive_upload_file':
      subject = S(a.name) || undefined;
      text = S(a.content) || undefined;
      break;
    default: {
      // Platform / MCP tools: the common id + text fields.
      for (const k of ['chatId', 'projectId', 'instanceId', 'id', 'to', 'channel', 'recipient', 'email']) {
        if (typeof a[k] === 'string' && a[k].trim()) targets.push(k === 'channel' ? normalizeChannel(a[k]) : a[k].trim().toLowerCase());
      }
      subject = S(a.title ?? a.subject ?? a.name) || undefined;
      text = S(a.content ?? a.message ?? a.prompt ?? a.text ?? a.body ?? a.task) || undefined;
    }
  }
  return { tool, category, targets: [...new Set(targets.filter(Boolean))], ...(subject ? { subject } : {}), ...(text ? { text } : {}) };
}

const domainOf = (addr: string): string | null => {
  const m = /@([a-z0-9.-]+\.[a-z]{2,})$/.exec(addr);
  return m ? m[1] : null;
};
const inDomain = (domain: string, root: string) => domain === root || domain.endsWith(`.${root}`);

/**
 * Does an UNDERSTOOD rule apply to this call? 'unknown' when the rule names a
 * #channel and the call carries an unresolvable Slack channel id.
 */
export function matchCustomRule(rule: ParsedCustomRule, action: ActionDescriptor): 'yes' | 'no' | 'unknown' {
  if (rule.loosening || !rule.understood) return 'no';
  if (rule.categories.length && !rule.categories.includes(action.category)) return 'no';
  let unknown = false;
  if (rule.targets.length) {
    let hit = false;
    for (const t of rule.targets) {
      if (t.startsWith('#')) {
        if (action.targets.includes(t)) hit = true;
        else if (action.targets.some((x) => /^[cg][a-z0-9]{6,}$/.test(x))) unknown = true;
      } else if (t.startsWith('@')) {
        const root = t.slice(1);
        if (action.targets.some((x) => { const d = domainOf(x); return d ? inDomain(d, root) : false; })) hit = true;
      } else if (action.targets.includes(t)) hit = true;
    }
    if (!hit) return unknown ? 'unknown' : 'no';
  }
  if (rule.outsideDomains.length) {
    const recipients = action.targets.filter((x) => domainOf(x));
    if (!recipients.length) return rule.targets.length ? 'yes' : 'no';
    const external = recipients.some((x) => !rule.outsideDomains.some((root) => inDomain(domainOf(x)!, root)));
    if (!external) return 'no';
  }
  return 'yes';
}

/** One line for Account → Approvals: how Digby reads this custom rule. */
export function interpretCustomRule(text: string): { understood: boolean; loosening: boolean; summary: string } {
  const p = parseCustomRule(text);
  if (p.loosening) {
    return { understood: false, loosening: true, summary: 'This reads like a request to ask less. Custom rules can only make Digby more careful, so it never applies. Use the category controls to relax a rule.' };
  }
  if (!p.understood) {
    return { understood: false, loosening: false, summary: 'Digby’s judge model checks this rule against each action. If it can’t check, Digby asks to be safe.' };
  }
  const parts: string[] = [];
  if (p.categories.length) parts.push(`applies to ${p.categories.map((c) => categoryDef(c).label.toLowerCase()).join(', ')}`);
  if (p.targets.length) parts.push(`when the target is ${p.targets.join(', ')}`);
  if (p.outsideDomains.length) parts.push(`when anyone is outside ${p.outsideDomains.join(', ')}`);
  return { understood: true, loosening: false, summary: `Matched by keywords: ${parts.join(', ')}.` };
}
