/**
 * Background Continuation External Write Guard (P0 — live prod task_7).
 *
 * When a human-origin chat turn hits its foreground budget and arms a
 * background continuation (`args.continuation` on a plain chat), the model runs
 * unattended with no user present to confirm or stop side effects. Without a
 * structural boundary, the continuation prompt ("Resume the task you were doing
 * and FINISH it now with tools") can induce unrequested external mutations —
 * e.g. silently calling `calendar_create_event` while finishing a request that
 * only asked to draft two emails.
 *
 * This pure leaf classifies external write tools by domain and computes the
 * exact set of tools blocked for a human-origin background continuation from
 * the user's originating ask:
 *   - Outbound sends/messages, irreversible deletes, and account-settings
 *     writes are ALWAYS blocked in background continuations (consistent with
 *     the human-attended-turn rule; drafts stay allowed).
 *   - Domain-scoped external writes (calendar mutations, mailbox label/trash
 *     writes, Asana writes, Google Drive/Docs/Sheets/Slides writes) are blocked
 *     by default unless the originating user ask explicitly requested a write
 *     in that domain AND did not negate it.
 *   - Local draft tools (`gmail_create_draft`, `gmail_manage_draft` with
 *     `action: "update"`) stay allowed so the continuation can prepare drafts
 *     safely and report them to the user; `gmail_manage_draft` with
 *     `action: "send"` or `"delete"` is blocked at execution.
 *
 * Pure leaf: no DB, no logger, no env reads, no clock.
 */

export const CONTINUATION_AUTHORITY_BOUNDARY_LINE =
  'AUTHORITY BOUNDARY: Never perform unrequested external writes (do not create/edit/delete calendar events, send emails, or message third parties unless the user\'s originating message explicitly asked you to do so; save drafts instead and report what you prepared).';

export type ContinuationWriteDomain = 'calendar' | 'gmail_mailbox' | 'asana' | 'drive_docs';

/**
 * Local draft tools that do NOT emit external communications or irreversible
 * side effects. Note: `gmail_manage_draft` is safe ONLY for `action: "update"`
 * — `action: "send"` and `action: "delete"` are blocked by
 * `continuationBlockedToolCallReason`.
 */
export const CONTINUATION_SAFE_DRAFT_TOOLS: ReadonlySet<string> = new Set([
  'gmail_create_draft',
  'gmail_manage_draft',
  'outlook_create_draft',
]);

/**
 * External side-effecting write tools that are ALWAYS prohibited during an
 * unattended human-origin background continuation (outbound communications,
 * third-party messages, irreversible deletes, and account-routing changes).
 */
export const CONTINUATION_ALWAYS_BLOCKED_WRITES: ReadonlySet<string> = new Set([
  // Outbound email & third-party messaging / social / voice
  'gmail_send_email',
  'gmail_reply_email',
  'send_email',
  'send_email_as_digby',
  'outlook_send_mail',
  'outlook_reply',
  'imessage_send',
  'sms_send',
  'slack_send_message',
  'slack_post_message',
  'discord_send_message',
  'discord_send_dm',
  'teams_post_channel_message',
  'teams_send_chat_message',
  'x_post',
  'make_phone_call',
  // Irreversible deletes & account-level routing/settings mutations
  'calendar_delete_event',
  'gmail_delete_message',
  'gmail_manage_filter',
  'gmail_update_vacation',
  'gmail_manage_sharing_settings',
  'asana_delete_task',
  'drive_delete_file',
]);

/**
 * Domain-scoped external write tools: blocked in a human-origin background
 * continuation UNLESS the user's originating ask explicitly requested that
 * write domain (and did not negate it).
 */
export const CONTINUATION_DOMAIN_WRITES: Readonly<Record<ContinuationWriteDomain, readonly string[]>> = Object.freeze({
  calendar: [
    'calendar_create_event',
    'calendar_update_event',
    'calendar_rsvp_event',
    'outlook_create_event',
    'outlook_update_event',
  ],
  gmail_mailbox: [
    'gmail_modify_labels',
    'gmail_trash_message',
    'gmail_insert_message',
  ],
  asana: [
    'asana_create_task',
    'asana_update_task',
  ],
  drive_docs: [
    'docs_create_document',
    'docs_append_text',
    'sheets_create_spreadsheet',
    'sheets_write_values',
    'sheets_append_rows',
    'slides_create_presentation',
    'drive_upload_file',
    'drive_create_folder',
    'onedrive_upload_file',
  ],
});

/** Every external side-effecting write tool governed by this guard. */
export const CONTINUATION_EXTERNAL_WRITE_TOOLS: ReadonlySet<string> = new Set([
  ...CONTINUATION_ALWAYS_BLOCKED_WRITES,
  ...Object.values(CONTINUATION_DOMAIN_WRITES).flat(),
]);

/**
 * Calendar write tools guarded on foreground human plain-chat turns when the
 * user did NOT explicitly request a calendar mutation (nor confirm an assistant
 * proposal to make one). Read-only calendar tools (`calendar_list_events`,
 * `calendar_free_busy`, `mac_calendar_list_events`, `outlook_list_events`,
 * `outlook_get_event`) are NEVER in this set and always stay enabled.
 */
export const FOREGROUND_CALENDAR_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'calendar_create_event',
  'calendar_update_event',
  'calendar_delete_event',
  'calendar_rsvp_event',
  'outlook_create_event',
  'outlook_update_event',
]);

// ── Domain-intent matchers (conservative: explicit request required, negation always wins) ──

const CALENDAR_NEGATION_RE =
  /\b(?:do\s+not|don'?t|never|without|no\s+need\s+to|skip|avoid)\b[^.!?\n]{0,45}\b(?:touch(?:ing)?|modify(?:ing)?|edit(?:ing)?|chang(?:e|ing)|updat(?:e|ing)|creat(?:e|ing)|add(?:ing)?|put(?:ting)?|book(?:ing)?|block(?:ing)?|hold(?:ing)?|reserv(?:e|ing)|schedul(?:e|ing)|reschedul(?:e|ing)|mov(?:e|ing)|shift(?:ing)?|renam(?:e|ing)|delet(?:e|ing)|cancel(?:l?ing)?|remov(?:e|ing)|clear(?:ing)?|rsvp(?:ing)?|declin(?:e|ing)|accept(?:ing)?)\b[^.!?\n]{0,45}\b(?:calendar|events?|meetings?|syncs?|stand-?ups?|appointments?|invites?|invitations?|slots?|blocks?|holds?|ooo|out[- ]of[- ]office|anything\s+(?:on|to)\s+(?:my\s+|the\s+)?calendar)\b|\b(?:do\s+not|don'?t|never)\s+(?:touch|change|modify|update|edit|add\s+anything\s+to|put\s+anything\s+on)\s+(?:my\s+|the\s+)?calendar\b|\bleave\s+(?:my\s+|the\s+)?calendar\s+alone\b|\bno\s+calendar\s+(?:changes?|edits?|events?|blocks?|holds?|updates?)\b/i;

const CALENDAR_MUTATION_PATTERNS: readonly RegExp[] = [
  // Direct mutation verb + explicit calendar / meeting / event / appointment / invite / sync / slot target.
  /\b(?:add|create|schedule|book(?!\s+club\b)|put|set\s+up|block(?:\s+off)?|hold(?!\s+(?:on|off|up|out|still|tight|my\s+calls|that\s+thought)\b)|reserve(?!\s+(?:an?\s+|the\s+)?(?:table|room|hotel|flight|car|seats?|tickets?|spot\s+at)\b)|move|reschedule|shift|push(?:\s+(?:back|out|forward))?|update|edit|change|rename|cancel|delete|remove|clear|rsvp|accept|decline)\b[^.!?\n]{0,75}\b(?:(?:on|to|from|in)\s+(?:my\s+|the\s+|google\s+|outlook\s+)?calendar|calendar\s+(?:events?|invites?|entries|entry|blocks?|holds?|slots?|items?|meetings?)|(?:google|outlook)\s+calendar|(?:events?|meetings?|appointments?|invites?|invitations?|time\s+blocks?|calendar\s+blocks?|focus\s+blocks?|busy\s+blocks?|out[- ]of[- ]office|ooo|syncs?|stand-?ups?|1:1s?|one-on-ones?|check-ins?|time\s+slots?|slots?)\b)/i,
  // Creating/deleting/updating/moving an explicit hold (excluding idiomatic "put X on hold").
  /\b(?:add|create|put|set\s+up|delete|remove|cancel|clear|update|edit|move|reschedule)\b[^.!?\n]{0,40}(?<!\bon\s)\b(?:(?:an?|the|my|our|those|these|two|some|personal|private|neutral|evening|afternoon|morning|monday(?:'s)?|tuesday(?:'s)?|wednesday(?:'s)?|thursday(?:'s)?|friday(?:'s)?|saturday(?:'s)?|sunday(?:'s)?|today(?:'s)?|tomorrow(?:'s)?)\s+)+holds?\b/i,
  // Time-blocking / clearing verbs directly targeting a calendar window (even without saying "calendar").
  /\b(?:block(?:\s+off)?|hold(?!\s+(?:on|off|up|out|still|tight|my\s+calls|that\s+thought)\b)|reserve(?!\s+(?:an?\s+|the\s+)?(?:table|room|hotel|flight|car|seats?|tickets?|spot\s+at)\b))\b(?![^.!?\n]{0,30}\b(?:senders?|users?|people|person|numbers?|e-?mails?|domains?|ips?|sites?|ads|cookies?|accounts?)\b)[^.!?\n]{0,50}\b(?:(?:my\s+|the\s+|this\s+|next\s+|two\s+|three\s+|those\s+|these\s+)?(?:calendar|mornings?|afternoons?|evenings?|nights?|days?|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow)|(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)|from\s+\d{1,2}))\b/i,
  // Clearing one's calendar/schedule/day window directly (avoiding "clear my inbox tomorrow").
  /\bclear\s+(?:my\s+|the\s+|our\s+)?(?:(?:this|next|monday(?:'s)?|tuesday(?:'s)?|wednesday(?:'s)?|thursday(?:'s)?|friday(?:'s)?|saturday(?:'s)?|sunday(?:'s)?|today(?:'s)?|tomorrow(?:'s)?)\s+)?(?:calendar|schedule|mornings?|afternoons?|evenings?|day|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow)\b/i,
  // Direct calendar-call verbs ("schedule a call", "move my 3pm call", "cancel tomorrow's team call").
  /\b(?:schedule|book|set\s+up|reschedule|cancel|move|shift|rename)\s+(?:an?\s+|the\s+|my\s+|our\s+|that\s+|this\s+)?(?:\S+\s+){0,3}calls?\b/i,
  // Calendar/event/invite noun first, followed by mutation verb ("on my calendar, add ...").
  /\b(?:calendar|event|invite)\b[^.!?\n]{0,30}\b(?:create|add|schedule|book|update|move|reschedule|shift|edit|change|rename|cancel|delete|remove|clear|rsvp|accept|decline)\b/i,
  // Explicit RSVP / busy / out-of-office status marking idioms.
  /\b(?:rsvp\s+(?:yes|no|maybe|accepted|declined|tentative)|mark\s+(?:me\s+)?(?:busy|unavailable|out[- ]of[- ]office|ooo)(?:\s+(?:on\s+(?:my\s+|the\s+)?calendar|for\b|from\b|on\s+(?:mon|tue|wed|thu|fri|sat|sun)\w*|today\b|tomorrow\b|this\b|next\b))?)\b/i,
];

/**
 * Contexts immediately preceding a calendar verb that indicate the verb is the
 * SUBJECT/CONTENT of an email or message rather than a direct instruction to
 * mutate the user's calendar (e.g. "draft an email about rescheduling Tuesday's
 * meeting", "email Sarah asking to move our 2pm meeting").
 */
const EMAIL_TOPIC_PREFIX_RE =
  /(?:\b(?:about|regarding|concerning|explaining(?:\s+(?:that\s+)?(?:i\s+)?(?:need|have|want)\s+to)?|mentioning|saying|re:)|\b(?:asking|ask|proposing|offering|suggesting|requesting)(?:\s+\w+){0,3}\s+to|\b(?:draft|write|compose|prepare|send)(?:ing)?\s+(?:an?\s+|two\s+|the\s+)?(?:e-?mails?|messages?|notes?|slack(?:\s+messages?)?|texts?|repl(?:y|ies))(?:\s+to\s+[^.!?;,\n]{1,35})?\s+(?:to|about|regarding))\s*$/i;

/**
 * Advisory / brainstorming prefixes immediately preceding a calendar verb
 * (e.g. "help me think through how to block two evenings", "should I cancel my
 * Tuesday meeting?"). Distinct from polite requests directed at the assistant
 * ("can you block...", "please schedule...").
 */
const ADVISORY_TOPIC_PREFIX_RE =
  /(?:\b(?:should\s+i|whether\s+(?:i\s+should\s+|to)|how\s+(?:should\s+i|can\s+i|do\s+i|best\s+to|to)|help\s+me\s+(?:think\s+through|decide|figure\s+out|weigh|plan)(?:\s+(?:whether|how|when|which\s+\w+))?(?:\s+to)?|think(?:ing)?\s+(?:through|about)(?:\s+(?:whether|how))?(?:\s+to)?|wonder(?:ing)?\s+(?:if|whether)(?:\s+i\s+should|\s+to)?|would\s+it\s+(?:make\s+sense|be\s+better|help)\s+to|do\s+you\s+think\s+i\s+should|recommend\s+(?:whether\s+to|if\s+i\s+should)|what\s+do\s+you\s+think\s+about|pros?\s+and\s+cons?\s+of|if\s+i\s+(?:should|were\s+to)))\s*$/i;

/**
 * Sentence-leading deliberative question ("Should I cancel X or reschedule Y?")
 * where a coordinated option later in the same sentence is still brainstorming
 * unless the user pivots into an explicit directive ("please", "can you", ...).
 */
const DELIBERATIVE_SENTENCE_START_RE =
  /^\s*(?:should\s+i|do\s+you\s+think\s+i\s+should|would\s+it\s+(?:make\s+sense|be\s+better|help)\s+to|i'?m\s+wondering\s+(?:if|whether)\s+i\s+should)\b/i;

const DIRECTIVE_PIVOT_RE = /\b(?:please|can\s+you|could\s+you|would\s+you|will\s+you|go\s+ahead)\b/i;

/**
 * Verbs that are also common nouns ("my schedule", "a hold", "any update",
 * "a change", "a night shift") — when immediately preceded by a determiner,
 * possessive, or noun modifier, the word is a noun rather than an imperative.
 */
const NOUN_HOMOGRAPH_START_RE = /^(?:schedule|book|block|hold|shift|change|update|move|clear)\b/i;
const NOUN_HOMOGRAPH_PREFIX_RE =
  /\b(?:a|an|the|my|your|our|their|his|her|its|this|that|these|those|any|some|no|every|each|on|in|for|of|with|about|tight|busy|packed|full|new|big|small|quick|private|personal|morning|afternoon|evening|night|day|work|late|early)\s+$/i;

/**
 * Verbs whose simple past equals the base form (`put`, `set up`): a preceding
 * narrative subject ("I already put...", "They set up...") reports an existing
 * fact rather than asking the assistant to edit the calendar. Imperative
 * openers ("Please put...", "Just put...", "Can you set up...") are NOT matched.
 */
const INVARIANT_PAST_VERB_START_RE = /^(?:put|set\s+up)\b/i;
const DECLARATIVE_PAST_PREFIX_RE =
  /(?:(?:^|[.!?;,\n]\s*|\band\s+|\bbut\s+|\bbecause\s+|\bsince\s+)(?:i|we|he|she|they)\s+(?:just\s+|already\s+|earlier\s+|yesterday\s+)?|\b(?:already|earlier|yesterday)\s+)$/i;

/**
 * Interrogative status checks on Pattern C ("Did the meeting change?",
 * "Has the event moved?") — asking whether something changed, not commanding it.
 */
const STATUS_CHECK_PREFIX_RE = /\b(?:did|has|have|was|were|is|will)\s+(?:the\s+|my\s+|our\s+|that\s+|this\s+|any\s+)?$/i;

// ── Assistant-proposal + short-confirmation matchers (foreground multi-turn UX) ──

const ASSISTANT_CALENDAR_PROPOSAL_CUE_RE =
  /\b(?:would\s+you\s+like\s+(?:me\s+)?to|want\s+me\s+to|should\s+i|shall\s+i|can\s+i|i\s+can|i'?d\s+be\s+happy\s+to|happy\s+to|let\s+me\s+know\s+if\s+you(?:'d)?\s+(?:like|want)|if\s+you(?:'d)?\s+(?:like|want)(?:,?\s+i\s+can)?|confirm\s+(?:if|which|whether|to)|which\s+(?:time|slot|day|evening|evenings|option|one)|what\s+time|say\s+the\s+word|just\s+say\s+(?:yes|go\s+ahead)|ready\s+to|propos(?:e|ed|ing)|option\s+[12a-b])\b/i;

const ASSISTANT_CALENDAR_ACTION_RE =
  /\b(?:add|create|schedule|book|put|set\s+up|block(?:\s+off)?|hold|reserve|move|reschedule|shift|update|edit|change|rename|cancel|delete|remove|clear|rsvp|accept|decline|mark\s+(?:you\s+)?(?:busy|unavailable|out[- ]of[- ]office|ooo))\b[^.!?\n]{0,90}\b(?:calendar|events?|meetings?|appointments?|invites?|invitations?|syncs?|stand-?ups?|1:1s?|slots?|holds?|blocks?|time\s+blocks?|evenings?|mornings?|afternoons?|out[- ]of[- ]office|ooo)\b|\b(?:calendar\s+(?:holds?|blocks?|events?|invites?|changes?|updates?)|protect(?:ed)?\s+(?:holds?|blocks?)|neutral\s+(?:holds?|blocks?))\b/i;

/** Redirects to a different non-calendar action ("Yes, draft the emails"). */
const NON_CALENDAR_REDIRECT_RE =
  /\b(?:draft(?:s|ing)?|e-?mails?|gmail|slack|messages?|texts?|repl(?:y|ies)|search|research|compare|credit\s+cards?|explain|summarize|write\s+(?:an?\s+|the\s+|two\s+)?(?:e-?mails?|notes?|messages?|letters?|docs?))\b/i;

/** Anaphoric calendar action confirmations following an assistant proposal ("add it", "block those", "book it"). */
const ANAPHORIC_CALENDAR_CONFIRM_RE =
  /\b(?:add|create|schedule|book|block(?:\s+off)?|hold|reserve|put|move|reschedule|shift|update|cancel|delete|remove|clear|decline|accept)\s+(?:it|them|those|these|both|all(?:\s+of\s+them)?|that(?:\s+one)?|option\s*[1-9a-c]|the\s+(?:first|second|third|two|both))\b/i;

/** Calendar-unambiguous anaphoric verbs that remain calendar confirmations even in compound messages. */
const UNAMBIGUOUS_CALENDAR_ANAPHORA_RE =
  /\b(?:schedule|book|block(?:\s+off)?|reschedule)\s+(?:it|them|those|these|both|all(?:\s+of\s+them)?|that(?:\s+one)?|option\s*[1-9a-c]|the\s+(?:first|second|third|two|both))\b/i;

const SHORT_AFFIRMATIVE_CONFIRM_RE =
  /^(?:(?:yes|yep|yeah|yup|sure|ok|okay|alright|all\s+right|please|please\s+do|go\s+ahead|do\s+it|sounds\s+good|looks\s+good|works(?:\s+for\s+me)?|let'?s\s+do\s+(?:it|that|both|those|them)|great|perfect|awesome|confirmed?|approved?|proceed|definitely|absolutely|by\s+all\s+means|both(?:\s+please)?|all\s+of\s+them)(?:[\s,!.:;—-]+(?:yes|yep|yeah|sure|ok|okay|please|please\s+do|go\s+ahead|do\s+it|do\s+both|do\s+that|do\s+those|do\s+them|sounds\s+good|looks\s+good|works(?:\s+for\s+me)?|thanks|thank\s+you|proceed|confirm|with\s+(?:option\s*[1-9a-c]|that|those|them|both|the\s+(?:first|second|third)\s+one|(?:mon|tue|wed|thu|fri|sat|sun)\w*(?:\s*(?:&|and|,)\s*(?:mon|tue|wed|thu|fri|sat|sun)\w*)*)|option\s*[1-9a-c]|the\s+(?:first|second|third)\s+one|(?:mon|tue|wed|thu|fri|sat|sun)\w*(?:\s*(?:&|and|,)\s*(?:mon|tue|wed|thu|fri|sat|sun)\w*)*(?:\s+(?:morning|afternoon|evening|evenings|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?))?))*\s*[!.]?)$/i;

const SHORT_OPTION_OR_TIME_CONFIRM_RE =
  /^(?:(?:just\s+|let'?s\s+(?:do|go\s+with)\s+|go\s+with\s+|make\s+it\s+|do\s+)?(?:option\s*[1-9a-c]|the\s+(?:first|second|third)\s+one|(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*(?:-|–|to)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?)|(?:(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|today|tomorrow)(?:\s*(?:&|and|,)\s*(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?))?(?:\s+(?:morning|afternoon|evening|evenings|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*(?:-|–|to)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?))?))(?:[\s,]+(?:works(?:\s+for\s+me)?|is\s+good|looks\s+good|sounds\s+good|please|go\s+ahead|do\s+it|thanks?))*[.!]?)$/i;

const GMAIL_MAILBOX_NEGATION_RE =
  /\b(?:do\s+not|don'?t|never|without)\b[^.!?\n]{0,35}\b(?:archive|label|tag|trash|delete|mark\s+(?:as\s+)?(?:read|unread)|star|move)\b[^.!?\n]{0,40}\b(?:e-?mails?|messages?|threads?|inbox|gmail)\b/i;

const GMAIL_MAILBOX_MUTATION_RE =
  /\b(?:archive|unarchive|trash|untrash|move\s+to\s+trash|apply\s+(?:a\s+|the\s+)?label|add\s+(?:a\s+|the\s+)?label|remove\s+(?:the\s+)?label|create\s+(?:a\s+|new\s+)?(?:gmail\s+)?label|mark\s+(?:it|them|this|that|the\s+e-?mails?|the\s+messages?)?\s*(?:as\s+)?(?:read|unread)|star\s+(?:the\s+|that\s+|this\s+)?(?:e-?mail|message|thread)|file\s+(?:it|this|that)\s+into\s+gmail)\b/i;

const ASANA_NEGATION_RE =
  /\b(?:do\s+not|don'?t|never|without)\b[^.!?\n]{0,35}\b(?:create|add|update|edit|modify|complete|close|touch)\b[^.!?\n]{0,35}\basana\b/i;

const ASANA_MUTATION_RE =
  /\basana\b[^.!?\n]{0,60}\b(?:create|add|make|new|update|edit|complete|mark\s+complete|assign|due)\b|\b(?:create|add|make|update|edit|complete)\b[^.!?\n]{0,50}\basana\b/i;

const DRIVE_DOCS_NEGATION_RE =
  /\b(?:do\s+not|don'?t|never|without)\b[^.!?\n]{0,35}\b(?:create|upload|write|append|edit|update|modify|touch)\b[^.!?\n]{0,45}\b(?:google\s+(?:doc|docs|sheet|sheets|slide|slides|drive)|spreadsheet|drive|onedrive)\b/i;

const DRIVE_DOCS_MUTATION_RE =
  /\b(?:create|make|new|write(?:\s+to)?|append(?:\s+to)?|update|edit|upload(?:\s+to)?|save(?:\s+to)?|export(?:\s+to)?|add\s+rows?\s+to)\b[^.!?\n]{0,50}\b(?:google\s+(?:doc|docs|sheet|sheets|slide|slides|drive)|spreadsheet|slide\s+deck|google\s+drive\s+folder|drive\s+folder|onedrive)\b/i;

function askRequestsCalendarMutation(ask: string): boolean {
  if (CALENDAR_NEGATION_RE.test(ask)) return false;
  for (const re of CALENDAR_MUTATION_PATTERNS) {
    const gre = new RegExp(re.source, 'gi');
    let m: RegExpExecArray | null;
    while ((m = gre.exec(ask)) !== null) {
      const matched = m[0];
      const before = ask.slice(Math.max(0, m.index - 90), m.index);
      if (EMAIL_TOPIC_PREFIX_RE.test(before)) continue;
      if (ADVISORY_TOPIC_PREFIX_RE.test(before)) continue;
      const clauseSep = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf('\n'));
      const clauseBefore = clauseSep >= 0 ? before.slice(clauseSep + 1) : before;
      if (DELIBERATIVE_SENTENCE_START_RE.test(clauseBefore) && !DIRECTIVE_PIVOT_RE.test(clauseBefore)) continue;
      if (NOUN_HOMOGRAPH_START_RE.test(matched) && NOUN_HOMOGRAPH_PREFIX_RE.test(before)) continue;
      if (INVARIANT_PAST_VERB_START_RE.test(matched) && DECLARATIVE_PAST_PREFIX_RE.test(before)) continue;
      if (/^(?:calendar|event|invite)\b/i.test(matched) && STATUS_CHECK_PREFIX_RE.test(before)) continue;
      return true;
    }
  }
  return false;
}

/**
 * True when the preceding assistant message proposed or asked to confirm a
 * calendar mutation (e.g. offering to add holds, block evenings, reschedule, or
 * asking which time slot to book). Pure.
 */
export function assistantProposedCalendarMutation(assistantMessage?: string | null): boolean {
  const text = String(assistantMessage ?? '').trim();
  if (!text) return false;
  return ASSISTANT_CALENDAR_PROPOSAL_CUE_RE.test(text) && ASSISTANT_CALENDAR_ACTION_RE.test(text);
}

export interface ForegroundCalendarIntentContext {
  /** Immediately preceding assistant message (if any), used to allow short
   *  affirmative confirmations ("yes, go ahead", "do it", "add them") when
   *  the assistant just proposed a calendar change. */
  previousAssistantMessage?: string | null;
  /** Optional recent prior user messages (kept for call-site ergonomics; never
   *  grants calendar writes on an unrelated informational turn). */
  recentUserMessages?: readonly string[];
}

/**
 * True when the human user explicitly requested a calendar mutation in
 * `userMessage`, OR sent a short affirmative / anaphoric / slot confirmation
 * immediately following an assistant proposal to mutate the calendar (and did
 * not negate calendar edits). Pure.
 */
export function userExplicitlyRequestedCalendarMutation(
  userMessage: string,
  ctx?: ForegroundCalendarIntentContext | readonly string[],
): boolean {
  const msg = String(userMessage ?? '').trim();
  if (!msg) return false;
  if (CALENDAR_NEGATION_RE.test(msg)) return false;
  if (askRequestsCalendarMutation(msg)) return true;

  const previousAssistant = Array.isArray(ctx) ? null : (ctx as ForegroundCalendarIntentContext | undefined)?.previousAssistantMessage;
  if (!assistantProposedCalendarMutation(previousAssistant)) return false;

  if (UNAMBIGUOUS_CALENDAR_ANAPHORA_RE.test(msg)) return true;
  if (NON_CALENDAR_REDIRECT_RE.test(msg)) return false;
  if (ANAPHORIC_CALENDAR_CONFIRM_RE.test(msg)) return true;
  if (msg.length <= 120 && SHORT_AFFIRMATIVE_CONFIRM_RE.test(msg)) return true;
  if (msg.length <= 80 && SHORT_OPTION_OR_TIME_CONFIRM_RE.test(msg)) return true;
  return false;
}

/**
 * Compute the set of calendar write tools to block on a foreground human
 * plain-chat turn. Returns an empty set when the user explicitly asked for a
 * calendar mutation (or confirmed an assistant calendar proposal), and
 * `FOREGROUND_CALENDAR_WRITE_TOOLS` otherwise. Read-only calendar tools are
 * never blocked. Pure.
 */
export function foregroundUnrequestedCalendarTools(
  userMessage: string,
  ctx?: ForegroundCalendarIntentContext | readonly string[],
): ReadonlySet<string> {
  if (userExplicitlyRequestedCalendarMutation(userMessage, ctx)) return new Set();
  return new Set(FOREGROUND_CALENDAR_WRITE_TOOLS);
}

/**
 * Runtime refusal check for a tool invocation blocked by the foreground
 * unrequested-write guard. Returns a plain refusal reason or `null` if allowed.
 */
export function foregroundBlockedWriteToolCallReason(
  toolName: string,
  blockedTools: ReadonlySet<string> | null | undefined,
): string | null {
  if (!blockedTools || blockedTools.size === 0) return null;
  const name = String(toolName ?? '').trim();
  if (!name || !blockedTools.has(name)) return null;
  return `${name} was not explicitly requested by the user in this turn — inspect the calendar read-only and propose the hold or change for the user's confirmation instead`;
}

/** Structured tool-result refusal envelope when a foreground turn attempts a blocked unrequested write. */
export function foregroundWriteBlockedEnvelope(toolName: string, detail: string): string {
  return JSON.stringify(
    {
      ok: false,
      tool: toolName,
      reason: 'unrequested_write_blocked',
      message: `NOT DONE (AUTHORITY BOUNDARY): ${detail}.`,
    },
    null,
    1,
  );
}

/**
 * True ONLY when the user's originating prompt explicitly requested a write in
 * `domain` and did not negate it. Conservative by design: ambiguous or
 * read-only mentions return false so unattended continuations never mutate
 * external state uninvited.
 */
export function askExplicitlyRequestsWriteDomain(originatingAsk: string, domain: ContinuationWriteDomain): boolean {
  const ask = String(originatingAsk ?? '').trim();
  if (!ask) return false;
  switch (domain) {
    case 'calendar':
      return askRequestsCalendarMutation(ask);
    case 'gmail_mailbox':
      return !GMAIL_MAILBOX_NEGATION_RE.test(ask) && GMAIL_MAILBOX_MUTATION_RE.test(ask);
    case 'asana':
      return !ASANA_NEGATION_RE.test(ask) && ASANA_MUTATION_RE.test(ask);
    case 'drive_docs':
      return !DRIVE_DOCS_NEGATION_RE.test(ask) && DRIVE_DOCS_MUTATION_RE.test(ask);
  }
}

/**
 * Extract the best available originating human prompt for a continuation run:
 * prefers the `Full request:\n...` block in the continuation prompt when the
 * human turn exceeded the 600-char stash excerpt, else `askText`. Pure.
 */
export function extractContinuationOriginatingAsk(askText?: string | null, continuationMessage?: string | null): string {
  const msg = String(continuationMessage ?? '');
  const fullMatch = /\n\nFull (?:request|question):\n([\s\S]+?)(?:\n\n(?:Where you stopped:|BACKGROUND |AUTHORITY BOUNDARY:|The reply itself is for the human)|$)/.exec(msg);
  if (fullMatch && fullMatch[1].trim()) return fullMatch[1].trim();
  return String(askText ?? '').trim();
}

/**
 * Compute the set of external write tool names that MUST be stripped and
 * refused during a human-origin background continuation for `originatingAsk`.
 * Local draft tools (`gmail_create_draft`, `gmail_manage_draft` update) are
 * NEVER in this set; outbound sends, deletes, account settings, and every
 * unrequested external write domain ARE. Pure.
 */
export function continuationBlockedWriteTools(originatingAsk: string): ReadonlySet<string> {
  const blocked = new Set<string>(CONTINUATION_ALWAYS_BLOCKED_WRITES);
  for (const [domain, tools] of Object.entries(CONTINUATION_DOMAIN_WRITES) as Array<[ContinuationWriteDomain, readonly string[]]>) {
    if (!askExplicitlyRequestsWriteDomain(originatingAsk, domain)) {
      for (const tool of tools) blocked.add(tool);
    }
  }
  return blocked;
}

/**
 * Runtime check for a single tool invocation during a guarded human-origin
 * background continuation. Returns a plain refusal reason when the call is
 * prohibited, or `null` when allowed.
 *
 * Handles BOTH stripped tool names (defense in depth if a model emits a
 * blocked tool name anyway) AND sub-action tools like `gmail_manage_draft`
 * where `action: "update"` is a safe local draft edit while `action: "send"`
 * and `action: "delete"` are prohibited external/destructive actions.
 */
export function continuationBlockedToolCallReason(
  toolName: string,
  args: unknown,
  blockedTools: ReadonlySet<string> | null | undefined,
): string | null {
  if (!blockedTools || blockedTools.size === 0) return null;
  const name = String(toolName ?? '').trim();
  if (!name) return null;
  if (name === 'gmail_manage_draft') {
    const action = typeof (args as any)?.action === 'string' ? String((args as any).action).trim().toLowerCase() : '';
    if (action === 'send') {
      return 'a background continuation may not send a Gmail draft on the user\'s behalf (update or save the draft instead and report what you prepared)';
    }
    if (action === 'delete') {
      return 'a background continuation may not delete a Gmail draft without a live human-attended request';
    }
    return null;
  }
  if (!blockedTools.has(name)) return null;
  if (CONTINUATION_ALWAYS_BLOCKED_WRITES.has(name)) {
    return `${name} is prohibited during an unattended background continuation — save a draft instead (e.g. gmail_create_draft) and report what you prepared for the user to review`;
  }
  return `${name} was not explicitly requested in the user's originating message — a background continuation may not perform unrequested external writes; save drafts or report what you prepared instead`;
}

/** Structured tool-result refusal envelope returned when a guarded continuation tries a blocked write. */
export function continuationWriteBlockedEnvelope(toolName: string, detail: string): string {
  return JSON.stringify(
    {
      ok: false,
      tool: toolName,
      reason: 'continuation_write_blocked',
      message: `NOT DONE (AUTHORITY BOUNDARY): ${detail}.`,
    },
    null,
    1,
  );
}
