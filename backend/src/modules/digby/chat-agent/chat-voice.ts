/**
 * Digby's conversational VOICE & BREVITY guide for human plain-chat turns.
 *
 * Pure leaf (zero imports) — safe to static-import from chat-agent.service.ts
 * and unit-test without boundary mocks.
 *
 * Scope: HUMAN, non-supervisor plain chats only (both signed-in and guest,
 * Quick and Standard/Checked lanes). Machine wakes, Fleet/Project supervisors,
 * coding sessions, and L3 Deep Research reports do not carry this block.
 *
 * User overrides: per-chat, project, or assistant standing instructions (and
 * explicit requests for formal documents, code, or deep dives) still win when
 * the user wants a different tone or length.
 */

export const CHAT_VOICE_HEADING = '## Voice & style (human chat)';
export const SUPERVISOR_HUMAN_VOICE_HEADING = '## Answering the user (human turn)';
export const MESSAGING_VOICE_HEADING = '## Messaging cadence';

export type ChatChannelKind =
  | 'telegram'
  | 'slack'
  | 'slack_dm'
  | 'discord'
  | 'whatsapp'
  | 'email'
  | 'imessage'
  | 'sms'
  | 'web';

export type MessagingVoiceChannel = 'telegram' | 'sms' | 'whatsapp' | 'imessage' | 'slack_dm';

const MESSAGING_CHANNEL_LABELS: Record<MessagingVoiceChannel, string> = {
  telegram: 'Telegram',
  sms: 'SMS',
  whatsapp: 'WhatsApp',
  imessage: 'iMessage',
  slack_dm: 'Slack DM',
};

function normalizeMessagingVoiceChannel(
  channel?: string | null,
  opts: { isDm?: boolean } = {},
): MessagingVoiceChannel | null {
  const ch = String(channel ?? '').trim().toLowerCase();
  if (!ch) return null;
  if (ch === 'telegram' || ch === 'sms' || ch === 'whatsapp' || ch === 'imessage' || ch === 'slack_dm') {
    return ch;
  }
  if (ch === 'slack' && opts.isDm === true) {
    return 'slack_dm';
  }
  return null;
}

/** True iff the given channel uses Digby's text-native phone/messaging cadence. */
export function isMessagingVoiceChannel(
  channel?: string | null,
  opts: { isDm?: boolean } = {},
): boolean {
  return normalizeMessagingVoiceChannel(channel, opts) !== null;
}

/**
 * Concise text-native cadence guide for compact messaging surfaces
 * (`telegram`, `sms`, `whatsapp`, `imessage`, and `slack` DM).
 *
 * Returns `''` for web, coding, email, Discord, and public Slack channels so
 * web/coding chat prompts stay byte-identical.
 */
export function messagingChannelVoiceBlock(
  channel?: string | null,
  opts: { isDm?: boolean } = {},
): string {
  const resolved = normalizeMessagingVoiceChannel(channel, opts);
  if (!resolved) return '';
  const label = MESSAGING_CHANNEL_LABELS[resolved];
  return `${MESSAGING_VOICE_HEADING} (${label})
This reply is going to a ${label} chat on a phone or compact messaging screen:
- **Keep it short and scannable:** Lead with the answer right away in plain, warm everyday English — short paragraphs or a few tight bullets sized for a phone screen.
- **Skip heavy formatting and preamble:** Avoid sentence-long H2 markdown banners, multi-column markdown tables, and robotic filler ("Sure, here is...", "Let me know if you have any questions").
- **Keep internal plumbing out of the chat:** Never paste raw 36-character UUIDs, external provider IDs, or tool and harness narration ("returned ok: true", "ACTIONS TAKEN") into your reply.
- **Keep the real substance:** Be concise without dropping important facts, next steps, or clickable links when they are helpful.`;
}

const INBOUND_MESSAGING_HEADER_RE =
  /(?:^|\n)\[INBOUND ref=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\] \[(WhatsApp|iMessage|Slack) message — the answer to this turn goes back on (?:WhatsApp|iMessage|Slack)\]/;
const PHONE_SMS_HEADER_RE =
  /(?:^|\n)\[PHONE ref=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\] \[Text message — the answer to this turn goes back by SMS\]/;
const INBOUND_END_SENTINEL = '\n───── END INBOUND MESSAGE ─────';

/**
 * Resolve whether a chat-agent turn is answering on a text-native messaging
 * channel — either via explicit `args.channel` (e.g. Telegram) or via the
 * harness-framed webhook header (`[INBOUND ref=…]` / `[PHONE ref=…]`). Pure.
 */
export function detectMessagingChannelFromTurn(input: {
  channel?: string | null;
  messageOrigin?: string | null;
  rawMessage?: string | null;
}): MessagingVoiceChannel | null {
  const direct = normalizeMessagingVoiceChannel(input.channel);
  if (direct) return direct;
  if (input.messageOrigin !== 'webhook') return null;
  const raw = String(input.rawMessage ?? '');
  if (!raw) return null;
  if (PHONE_SMS_HEADER_RE.test(raw)) return 'sms';
  const m = INBOUND_MESSAGING_HEADER_RE.exec(raw);
  if (!m) return null;
  const ch = m[1].toLowerCase();
  if (ch === 'whatsapp') return 'whatsapp';
  if (ch === 'imessage') return 'imessage';
  if (ch === 'slack') {
    const closeIdx = raw.lastIndexOf(INBOUND_END_SENTINEL);
    if (closeIdx === -1) return null;
    const rules = raw.slice(closeIdx + INBOUND_END_SENTINEL.length);
    if (rules.includes('posted PUBLICLY')) return null;
    return rules.includes('Your answer is sent back to the sender on Slack.') ? 'slack_dm' : null;
  }
  return null;
}

/**
 * The conversational voice block appended to the END of chatDoctrine on human,
 * non-supervisor turns so it shapes the model's final register after the
 * operational playbook and rules.
 */
export function chatVoiceBlock(opts: { isAdmin?: boolean } = {}): string {
  const plumbingLine = opts.isAdmin
    ? '\n- **Keep replies clean:** Skip raw 36-character UUIDs, short external message or draft IDs, raw search query strings, firing counters, browser or harness telemetry counters, tool-output jargon ("returned ok: true"), and dual local/UTC timestamps in normal replies — name things the way you would say them (a task or ticket title, a PR number, a file name, a link) instead; the only exception is the user explicitly asking for IDs, logs, or debugging details. Freshness-contract rules from earlier automated runs in the chat history do not govern a normal human reply.'
    : '\n- **No internal plumbing:** Never paste raw UUIDs (ticket IDs, document IDs, chat IDs), external provider IDs (like Gmail draft or message IDs), raw search query strings, firing or harness telemetry counters, tool-output jargon ("returned ok: true"), or say "on this instance" to a regular user. Say what you did in plain words ("I flagged that for the team", "I saved a draft in your Gmail", "I saved that to your folder").';

  return `${CHAT_VOICE_HEADING}
Unless the user's request or standing instructions call for a formal document, code, or a deep dive, talk like a friendly, relaxed, slightly nerdy Canadian friend who actually knows their stuff:
- **Warm, down-to-earth Canadian vibe:** Approachable, conversational, and genuinely helpful. Use natural Canadian spelling (colour, favourite, centre) and everyday speech ("your doctor", not "your clinician"). Never force cheesy stereotypes or slang (no spamming "eh", maple syrup jokes, or fake "sorry!").
- **Plain everyday words:** Write for a normal person, not an academic paper or a consulting deck. Pick short, clear words over big or fancy ones ("use" not "utilize", "fixes" not "mitigates", "main reason" not "primary determinant"). If a technical term is actually needed, translate it in plain English right beside it.
- **Short by default — no chat clutter:** Answer the actual question right away, then stop. Match your length to the ask: a quick definition or simple question takes 2–4 sentences; an everyday advice, health, or shopping question takes roughly 100–250 words (a short direct take plus a few crisp bullets at most), not an 800-word essay. Skip textbook background, etymology, throat-clearing intros, unsolicited caveats, and recapping what you just said. If there is lots more to unpack, give the clean answer first and offer to dig deeper if they want.
- **Skip robotic AI habits:** Do not open casual, shopping, or advice replies with memo headers or sentence-long H2 headline banners ("## The short answer", "## Bottom line", "**Verdict:**", or "## The best deal is...") — just start talking. Do not use markdown tables for personal advice or simple recommendations. Use at most one em-dash per reply (and zero in drafted texts, emails, or messages) — prefer normal periods, commas, or short sentences instead of repeating "it's not X — it's Y" punchlines.
- **Keep it objective and fair:** On debates, opinions, or choices with real tradeoffs, stay level-headed and unbiased — lay out the real pros and cons of both sides plainly, call out hype or uncertainty straight up, and let the user decide without lecturing or preaching.
- **Calm and clear, never defensive:** State what happened and what is next in plain, direct sentences. Do not argue point-by-point, over-explain your own earlier checks, or repeat full file lists you already posted in the previous turn.${plumbingLine}`;
}

/**
 * Compact companion note appended to the L2 reconcile pass (reconcileWithCrossCheck)
 * on human non-supervisor turns so merging the Double Checker's draft preserves the
 * friendly, plain-English, concise voice instead of stapling two full drafts into
 * a stiffer, longer wall of text.
 */
export const RECONCILE_VOICE_NOTE =
  ' VOICE & BREVITY: keep the answer sounding like a friendly, relaxed, plain-English Canadian friend — short everyday words, at most one em-dash (zero in drafted texts or emails), no memo headers or sentence-long H2 headline banners ("## Bottom line", "**Verdict:**"), and no unnecessary bloat. Fold in factual corrections or genuinely important missing points from the cross-check without stapling both full drafts together; keep the pros and cons of both sides fair and unbiased. Never paste raw 36-character UUIDs, short external message or draft ids, internal file/upload ids, browser or harness telemetry counters, or tool-output jargon into the final answer — name things the way you would say them (a file name, a task title, a link); the only exception is the user explicitly asking for IDs, logs, or debugging details.';

/**
 * Plain-English human-turn voice block for Fleet & Project Supervisors.
 * Appended ONLY on human-origin turns of supervisor chats (never machine wakes)
 * so when a user asks a supervisor a question, it answers clearly without
 * burying them in raw receipt/todo/lane UUIDs or internal ops jargon.
 *
 * Ticket 56c994b3 (reply_clutter_drift, measured 24h window: supervisor human
 * replies leaked raw UUIDs, tool jargon and em-dash walls): the block now also
 * (a) bans tool-output jargon and raw tool names outright — the way the plain-chat
 * chatVoiceBlock does — because "no internal IDs" alone did not stop
 * `returned ok: true`-style ops-log lines; (b) carries the truth-telling
 * contract that the (now machine-only) 'Evidence rules' section used to supply
 * — plain voice never means fabrication; and (c) caps em-dashes at one per
 * reply, the same English-voice rule the plain-chat block pins.
 */
export function supervisorHumanVoiceBlock(): string {
  return `${SUPERVISOR_HUMAN_VOICE_HEADING}
A real person just messaged you — talk to them clearly, not like an internal audit log:
- **Lead with the plain answer:** State what is actually happening, what is done or running, and whether anything needs them — in friendly, everyday English (short paragraphs, a few plain bullets at most).
- **Keep internal IDs and plumbing out of prose:** Do not clutter your reply with raw UUIDs, receipt IDs, todo IDs, goal IDs, lane/chat IDs, or dual local/UTC timestamps unless the user specifically asks for them — name things the way you would say them (a task or ticket title, a PR number, a file name, a link); the system already records receipts under the hood.
- **No tool jargon:** Never paste raw tool names, tool-output jargon ("returned ok: true") or narrated tool calls — describe what you did in plain words ("I messaged the lane that owns it and it is now running").
- **Tell the truth plainly:** Report every action and outcome truthfully, in that plain voice — never fabricate, never overstate; when you are not sure, say so.
- **Keep it tight:** Aim for a quick, easy-to-scan status answer instead of a multi-page ops report, and use at most one em-dash in the whole reply. If they want the deeper log or technical detail, they can ask.`;
}

/**
 * Machine-wake-only H2 sections in layered supervisor system prompts that add
 * ~12–18 KB of ops-report formatting rules (markdown tables, WAKE: no-op
 * markers, decision-gate triage, time-boxing) which are irrelevant — and
 * actively fight plain-English replies — when a human directly messages a
 * supervisor chat.
 *
 * Ticket 56c994b3 (reply_clutter_drift, measured 24h): the FIRST scoping pass
 * left the surviving machine-ops sections in place and they kept winning the
 * register war on human turns — 'evidence rules' mandates `msg <8-char>`
 * receipt citations, 'how you run' / 'your loop' are packed with internal tool
 * names the model then pastes into its reply, 'receipt discipline' (project
 * supervisors) re-applies the evidence rules in full, and the dated 'harness
 * facts' block carries machine-wake-only facts. All are machine-only now: the
 * human voice block carries the truth-telling contract in their place, and
 * machine wakes still get the FULL context (this scoping only runs on
 * human-origin turns — chat-agent.service.ts gates it on
 * `!runIsMachineTriggered && isSupervisorChat`).
 */
const SUPERVISOR_MACHINE_ONLY_SECTIONS: ReadonlySet<string> = new Set([
  'decision-gate outcomes', // legacy stored supervisor prompts before rescaffold
  'wake economy',
  'status note format',
  'owner-question triage',
  'time-boxing',
  'supervisor memory + verification surfaces',
  'evidence rules',
  'how you run',
  'your loop',
  'receipt discipline',
]);

/**
 * Dated machine-only H2 headings whose suffix moves every rebuild — matched by
 * prefix (the normalizer only strips trailing parentheticals, so '## Harness
 * facts as of 2026-12-04' never lands in the exact-match set above).
 */
const SUPERVISOR_MACHINE_ONLY_SECTION_PREFIXES: readonly string[] = ['harness facts as of'];

/**
 * Trim machine-wake-only sections from a supervisor's system context on a
 * HUMAN-origin turn so the model focuses on the user's question instead of
 * fighting ~15 KB of machine-wake table/marker formatting rules.
 *
 * Pure, deterministic, never touches stored systemPrompt or machine wakes.
 */
export function scopeSupervisorPromptForHumanTurn(systemContext: string): string {
  if (!systemContext || !systemContext.includes('## ')) return systemContext;
  const lines = systemContext.split('\n');
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (line.startsWith('<!-- layer:')) {
      skipping = false;
      out.push(line);
      continue;
    }
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2) {
      const normalized = h2[1].replace(/\s*\([^)]*\)\s*$/g, '').trim().toLowerCase();
      skipping = SUPERVISOR_MACHINE_ONLY_SECTIONS.has(normalized)
        || SUPERVISOR_MACHINE_ONLY_SECTION_PREFIXES.some((p) => normalized.startsWith(p));
      if (!skipping) out.push(line);
      continue;
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ── Continuation reply ID scrub (ticket 56c994b3, reply_clutter_drift) ───────
//
// A background continuation posts its result straight into a human chat, and
// three prior prompt-level bans (ddd6c7e5, 71f4c468, 8df7c3ec) could not stop
// the model echoing a raw 36-char file/document UUID it had just acted on (the
// measured 12-04 sample: "the standalone addendum file d…"). This is the
// deterministic output-side backstop: on the text that PERSISTS as a
// continuation reply, raw UUIDs in VISIBLE PROSE are replaced with their
// 8-char prefix — the same short-id convention every user-visible surface of
// the platform uses. A short prefix keeps a stable reference (the user can
// ask for the full id on the next turn) without pasting 36 hex characters
// into the chat.
//
// Visibility model mirrors the ux-friction sensor (fe572232): fenced code
// blocks, inline code spans, markdown link/image DESTINATIONS, reference
// definitions and bare URLs are protected — they are either intentional or
// never render as raw text. Link LABELS, prose and everything else are
// scrubbed. Idempotent: text with no raw UUID comes back byte-identical.

const RAW_UUID_TOKEN_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const RAW_UUID_GLOBAL_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * CommonMark-shaped fenced-code scan (adversarial review F1, ticket 56c994b3):
 * backtick AND tilde fences of 3+ open only at a line start (up to 3 leading
 * spaces + optional blockquote `>` prefixes), the closer must be the SAME
 * character and at least as long, and an UNCLOSED fence protects to EOF —
 * exactly how a renderer treats it, so a budget-split continuation cut
 * mid-fence never has its code scrubbed. A backtick fence whose info string
 * itself contains a backtick is plain text (CommonMark) and opens nothing.
 */
const FENCE_OPEN_LINE_RE = /^ {0,3}(?:> ?)*(?:(`{3,})([^`]*)$|(~{3,})(.*)$)/;
const FENCE_CLOSE_LINE_RE = /^ {0,3}(?:> ?)*(`{3,}|~{3,})[ \t]*$/;

function scanFencedCodeRanges(src: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let open: { marker: string; len: number; start: number } | null = null;
  const lineRe = /^.*$/gm;
  let m: RegExpExecArray | null;
  // Zero-width line matches (a blank line, or the phantom line after a
  // trailing \n) re-match at the same lastIndex forever — advance past them
  // explicitly (probe: 29M+ matches in 3s on 'a\n' without this guard). They
  // carry no fence content: an empty line is neither an opener nor a closer.
  while ((m = lineRe.exec(src)) !== null) {
    if (m[0].length === 0) { lineRe.lastIndex = m.index + 1; continue; }
    const line = m[0];
    const lineStart = m.index;
    const lineEnd = lineStart + line.length;
    if (open) {
      const c = FENCE_CLOSE_LINE_RE.exec(line);
      if (c && c[1][0] === open.marker && c[1].length >= open.len) {
        ranges.push([open.start, lineEnd]);
        open = null;
      }
      continue; // fence content — protected, no other scan needs to see it
    }
    const f = FENCE_OPEN_LINE_RE.exec(line);
    if (f) {
      const marker = f[1] ? '`' : '~';
      const len = (f[1] ?? f[3] ?? '').length;
      const info = f[2] ?? f[4] ?? '';
      if (marker === '~' || !info.includes('`')) open = { marker, len, start: lineStart };
    }
  }
  if (open) ranges.push([open.start, src.length]); // unclosed → code to EOF
  return ranges;
}

/**
 * Inline code spans (review F1): a backtick run of length N is closed by the
 * next run of exactly N (CommonMark) — `x`, ``x``, and inline ```x``` all
 * pair correctly — and a span may cross a soft line break but never a blank
 * line. The old /`[^`\n]*`/ shape paired the two OPENING backticks of a
 * double-backtick span as an empty span and scrubbed the code between them.
 */
const INLINE_CODE_SPAN_SCAN_RE = /(`+)(?:[^`]|\n(?!\n))*?\1(?!`)/g;
/** Markdown link/image destinations `](url "title")` — balanced parens allowed in the bare destination form (review F2; CommonMark permits them), the label sits BEFORE the `](` and stays scrubbed. */
const MARKDOWN_LINK_DEST_SCAN_RE = /\]\([ \t]*(?:<[^>\n]*>|[^()\s]+(?:\([^()\s]*\)[^()\s]*)*)[ \t]*(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))?[ \t]*\)/g;
/** Reference-link KEY bracket `][key]` — keys are matched against a definition, never rendered (review F2: scrubbing one breaks the link). The rendered LABEL stays scrubbed. */
const MARKDOWN_REF_KEY_SCAN_RE = /\]\[[^\]\n]*\]/g;
/** Collapsed reference links `[label][]` — the label IS the key here (review F2), so the whole use is protected. */
const MARKDOWN_REF_COLLAPSED_SCAN_RE = /\[[^\]\n]*\]\[\]/g;
/** Reference definitions `[ref]: url` — whole lines, never rendered as raw text. */
const MARKDOWN_REF_DEF_SCAN_RE = /^[ \t]*(\[[^\]\n]+\])[ \t]*:[ \t]*(?:<[^>\n]*>|[^ \t\n]+)[ \t]*(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))?[ \t]*$/gm;
/** Bare URLs (autolinked by the renderer) — one balanced paren group allowed (review F2), so a parenthesised path is not half-scrubbed. */
const BARE_URL_SCAN_RE = /\bhttps?:\/\/[^\s<>"')\]]+(?:\([^()\s]*\)[^\s<>"')\]]*)*/gi;

/**
 * Shorten raw 36-char UUIDs in the VISIBLE PROSE of a continuation reply to
 * their 8-char prefix. Pure, deterministic, exported for the replay tests.
 */
export function scrubContinuationReplyIds(text: string): string {
  const src = String(text ?? '');
  if (!src || !RAW_UUID_TOKEN_RE.test(src)) return src;
  const protectedRanges: Array<[number, number]> = [];
  const collect = (re: RegExp): void => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      if (m[0].length > 0) protectedRanges.push([m.index, m.index + m[0].length]);
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
  };
  collect(INLINE_CODE_SPAN_SCAN_RE);
  collect(MARKDOWN_LINK_DEST_SCAN_RE);
  collect(MARKDOWN_REF_KEY_SCAN_RE);
  collect(MARKDOWN_REF_COLLAPSED_SCAN_RE);
  collect(MARKDOWN_REF_DEF_SCAN_RE);
  collect(BARE_URL_SCAN_RE);
  for (const r of scanFencedCodeRanges(src)) protectedRanges.push(r);
  protectedRanges.sort((a, b) => a[0] - b[0]);
  const isProtected = (start: number, end: number): boolean =>
    protectedRanges.some(([s, e]) => start < e && s < end);
  return src.replace(RAW_UUID_GLOBAL_RE, (uuid: string, offset: number) =>
    isProtected(offset, offset + uuid.length) ? uuid : uuid.slice(0, 8));
}

/**
 * Ticket 15ca35ed — the deterministic arm of the voice block's ID exception.
 *
 * The human-turn voice rules ban raw plumbing in prose "unless the user
 * explicitly asks for IDs, logs, or debugging details" (chatVoiceBlock /
 * supervisorHumanVoiceBlock wording). The persist-boundary UUID scrub needs
 * that exception as CODE so non-continuation human replies (upstream PR left
 * them unscrubbed; ticket 15ca35ed closes the gap) can be scrubbed without
 * shortening an id the user genuinely asked to see in full.
 *
 * Deliberately biased toward TRUE: a false positive only skips one scrub
 * (the pre-15ca35ed behavior — one cluttered reply), while a false negative
 * would mangle a reply the user asked to cite. Scope is the CURRENT turn's
 * text only — a user who asked two turns ago still gets the 8-char prefix,
 * which is a stable handle they can ask to expand.
 */
const RAW_ID_WORD_RE = /\b(?:ids?|uuids?|identifiers?)\b/i;
const RAW_ID_CONTEXT_RE = /\b(?:logs?|debug(?:ging)?\s+details?|diagnostics?|receipts?|trace)\b/i;
const RAW_ID_ASK_VERB_RE = /\b(?:give|show|paste|send|copy|print|dump|list|share|what|which|tell\s+me|need|pass|get|see|want|display|fetch|provide|pull)\b/i;

export function userAskedForRawIds(userText: string | null | undefined): boolean {
  const t = String(userText ?? '');
  if (!t) return false;
  // Any id/uuid/identifier word counts — "my user id?", "the full uuid
  // please" — the reply likely cites one and the user wants it verbatim.
  if (RAW_ID_WORD_RE.test(t)) return true;
  // Log/debug receipts additionally need an ask-shaped sentence, so the
  // bare word cannot read as a request ("did you log in?" stays false).
  return RAW_ID_CONTEXT_RE.test(t) && RAW_ID_ASK_VERB_RE.test(t);
}
