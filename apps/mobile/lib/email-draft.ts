/**
 * email-draft — pure parsers for BOTH email-sending surfaces in Digby chat:
 *   1. Real Gmail drafts (ticket b6952bd4): `extractGmailDraftFromParts(parts)`
 *      reads `tool_result` envelopes from `gmail_create_draft` / `gmail_manage_draft`.
 *   2. Legacy / in-band `[SEND_EMAIL to="..." subject="..." cc="..." bcc="..."]body[/SEND_EMAIL]`
 *      blocks: `parseEmailDraft(text)` & `extractEmailFromParts(parts, content)`.
 *
 * Also handles live-streaming tag stripping (`stripLiveTags`) and storage-clean
 * tag stripping (`stripForStorage`) so raw `[SEND_EMAIL]`, `[CANVAS]`, or
 * `[FOLLOWUPS]` markup never flashes or lingers in user-visible prose.
 */

export interface EmailDraft {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  bcc?: string;
}

export interface GmailDraftPart {
  draftId: string;
  account?: string;
}

const MAX_ATTR_SCAN = 4096;

/**
 * Quote-aware attribute extractor for `[SEND_EMAIL ...]` headers.
 * Handles double-quoted, single-quoted, and unquoted values, including escaped quotes.
 */
export function extractEmailAttr(attrs: string, key: string): string {
  const re = new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'((?:[^'\\\\]|\\\\.)*)'|([^\\s\\]]+))`, 'i');
  const m = re.exec(attrs);
  if (!m) return '';
  const raw = m[1] ?? m[2] ?? m[3] ?? '';
  return raw.replace(/\\(["'\\])/g, '$1').trim();
}

interface ParsedEmailBlock {
  start: number;
  end: number;
  attrs: string;
  body: string;
}

/** Find the closing `]` of an opener starting at `openEnd` (`[SEND_EMAIL` ends here), respecting quotes. */
function findOpenerClose(text: string, openEnd: number): number {
  const limit = Math.min(text.length, openEnd + MAX_ATTR_SCAN);
  let quote: '"' | "'" | null = null;
  for (let i = openEnd; i < limit; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && i + 1 < limit) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ']') {
      return i;
    }
  }
  return -1;
}

function findCardBlock(text: string): ParsedEmailBlock | null {
  const openerRe = /\[SEND_EMAIL(?=\s|\])/gi;
  let m: RegExpExecArray | null;
  while ((m = openerRe.exec(text)) !== null) {
    const start = m.index;
    const closeBracket = findOpenerClose(text, start + '[SEND_EMAIL'.length);
    if (closeBracket === -1) continue;
    const attrs = text.slice(start + '[SEND_EMAIL'.length, closeBracket);
    const closerRe = /\[\/SEND_EMAIL\]/gi;
    closerRe.lastIndex = closeBracket + 1;
    const cm = closerRe.exec(text);
    if (!cm) continue;
    const body = text.slice(closeBracket + 1, cm.index).trim();
    const to = extractEmailAttr(attrs, 'to');
    if (to) {
      return {
        start,
        end: cm.index + cm[0].length,
        attrs,
        body,
      };
    }
  }
  return null;
}

function mergeSpans(spans: Array<[number, number]>): Array<[number, number]> {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const c of sorted) {
    const last = merged[merged.length - 1];
    if (last && c[0] <= last[1]) last[1] = Math.max(last[1], c[1]);
    else merged.push([c[0], c[1]]);
  }
  return merged;
}

function applyCuts(text: string, cuts: Array<[number, number]>): string {
  if (!cuts.length) return text;
  let out = '';
  let cursor = 0;
  for (const [from, to] of cuts) {
    if (from > cursor) out += text.slice(cursor, from);
    if (to > cursor) cursor = to;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function emailDisplayCuts(text: string, card: ParsedEmailBlock | null): Array<[number, number]> {
  const cuts: Array<[number, number]> = [];
  if (card) cuts.push([card.start, card.end]);

  // Strip any remaining opener/closer tags while preserving un-carded prose bodies
  const closerPositions: number[] = [];
  const closerRe = /\[\/SEND_EMAIL\]/gi;
  let cm: RegExpExecArray | null;
  while ((cm = closerRe.exec(text)) !== null) {
    closerPositions.push(cm.index);
    cuts.push([cm.index, cm.index + cm[0].length]);
  }

  const openerRe = /\[SEND_EMAIL(?=\s|\]|$)/gi;
  let om: RegExpExecArray | null;
  let cPtr = 0;
  while ((om = openerRe.exec(text)) !== null) {
    const closeBracket = findOpenerClose(text, om.index + '[SEND_EMAIL'.length);
    if (closeBracket !== -1) {
      cuts.push([om.index, closeBracket + 1]);
      continue;
    }
    while (cPtr < closerPositions.length && closerPositions[cPtr] < om.index) cPtr++;
    const nextCloser = cPtr < closerPositions.length ? closerPositions[cPtr] : -1;
    cuts.push([om.index, nextCloser >= 0 ? nextCloser + '[/SEND_EMAIL]'.length : text.length]);
  }

  return mergeSpans(cuts);
}

/**
 * Parse a `[SEND_EMAIL ...]` block from assistant text.
 * Returns cleaned markdown (markup removed) and an `EmailDraft` when `to` is present.
 */
export function parseEmailDraft(text: string): { cleanText: string; emailDraft: EmailDraft | null } {
  if (!text || !/\[\/?send_email/i.test(text)) {
    return { cleanText: text || '', emailDraft: null };
  }
  const card = findCardBlock(text);
  let emailDraft: EmailDraft | null = null;
  if (card) {
    const to = extractEmailAttr(card.attrs, 'to');
    const subject = extractEmailAttr(card.attrs, 'subject');
    const cc = extractEmailAttr(card.attrs, 'cc');
    const bcc = extractEmailAttr(card.attrs, 'bcc');
    emailDraft = {
      to,
      subject,
      body: card.body,
      ...(cc ? { cc } : {}),
      ...(bcc ? { bcc } : {}),
    };
  }
  return { cleanText: applyCuts(text, emailDisplayCuts(text, card)), emailDraft };
}

/**
 * Extract a real Gmail draft reference from structured `tool_result` parts
 * (`gmail_create_draft` / `gmail_manage_draft`, ticket b6952bd4).
 * Last draft envelope wins; any draft later reported as sent is excluded.
 */
export function extractGmailDraftFromParts<P extends { type?: unknown; name?: unknown; result?: unknown }>(
  parts: ReadonlyArray<P> | null | undefined
): GmailDraftPart | null {
  if (!Array.isArray(parts)) return null;
  let found: GmailDraftPart | null = null;
  const sentDraftIds = new Set<string>();
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (p.type !== 'tool_result') continue;
    const name = String(p.name ?? '');
    if (name !== 'gmail_create_draft' && name !== 'gmail_manage_draft') continue;
    const raw =
      typeof p.result === 'string'
        ? p.result.trim()
        : p.result && typeof p.result === 'object'
          ? JSON.stringify(p.result)
          : '';
    if (!raw.startsWith('{')) continue;
    try {
      const env = JSON.parse(raw) as {
        ok?: unknown;
        account?: unknown;
        ids?: { draftId?: unknown };
        message?: unknown;
      };
      if (!env || env.ok !== true) continue;
      const draftId = typeof env.ids?.draftId === 'string' ? env.ids.draftId.trim() : '';
      if (!draftId) continue;
      const message = String(env.message ?? '');
      if (/^Sent Gmail draft\b/.test(message)) {
        sentDraftIds.add(draftId);
        if (found?.draftId === draftId) found = null;
        continue;
      }
      found = {
        draftId,
        ...(typeof env.account === 'string' && env.account ? { account: env.account } : {}),
      };
    } catch {
      // non-JSON tool result — ignore
    }
  }
  if (found && sentDraftIds.has(found.draftId)) return null;
  return found;
}

/**
 * Extract an in-band `[SEND_EMAIL]` draft from structured parts (including tags
 * split across text parts) and return cleaned parts with tag markup excised.
 */
export function extractEmailFromParts<P extends { type?: unknown; text?: unknown }>(
  parts: ReadonlyArray<P>,
  content?: string
): { parts: P[]; emailDraft: EmailDraft | null } {
  const joined = parts
    .filter((p) => p && p.type === 'text')
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('');

  const card = findCardBlock(joined);
  let emailDraft: EmailDraft | null = null;
  if (card) {
    const to = extractEmailAttr(card.attrs, 'to');
    const subject = extractEmailAttr(card.attrs, 'subject');
    const cc = extractEmailAttr(card.attrs, 'cc');
    const bcc = extractEmailAttr(card.attrs, 'bcc');
    emailDraft = {
      to,
      subject,
      body: card.body,
      ...(cc ? { cc } : {}),
      ...(bcc ? { bcc } : {}),
    };
  } else if (content) {
    emailDraft = parseEmailDraft(content).emailDraft;
  }

  const hasMarker = parts.some(
    (p) => p && p.type === 'text' && typeof p.text === 'string' && /\[\/?send_email/i.test(p.text)
  );
  if (!hasMarker) return { parts: parts as P[], emailDraft };

  const cuts = emailDisplayCuts(joined, card);
  const ranges: Array<{ index: number; from: number; to: number }> = [];
  let pos = 0;
  parts.forEach((p, index) => {
    if (!p || p.type !== 'text') return;
    const text = typeof p.text === 'string' ? p.text : '';
    ranges.push({ index, from: pos, to: pos + text.length });
    pos += text.length;
  });

  const next = parts
    .map((p, i) => {
      const range = ranges.find((r) => r.index === i);
      if (!range) return p;
      const text = typeof p.text === 'string' ? p.text : '';
      const localCuts = cuts
        .filter((c) => c[0] < range.to && c[1] > range.from)
        .map(
          (c) =>
            [Math.max(c[0], range.from) - range.from, Math.min(c[1], range.to) - range.from] as [
              number,
              number,
            ]
        );
      if (!localCuts.length) return p;
      const kept = applyCuts(text, localCuts);
      return kept === text ? p : { ...p, text: kept };
    })
    .filter((p) => !p || p.type !== 'text' || (typeof p.text === 'string' && p.text.trim().length > 0));

  return { parts: next, emailDraft };
}

/**
 * Derive card status reactively from persisted `metadata.emailSent?.at`
 * (ticket ba5cee97) so reopening a chat always shows "Sent" and never re-arms Send.
 */
export function resolveEmailCardState(
  persistedSentAt: string | undefined,
  localState: 'idle' | 'sending' | 'sent' | 'cancelled'
): 'idle' | 'sending' | 'sent' | 'cancelled' {
  if (persistedSentAt && persistedSentAt.trim()) return 'sent';
  return localState;
}

/**
 * Strip `[CANVAS]`, `[FOLLOWUPS]`, and (while streaming) partial/complete
 * `[SEND_EMAIL]` blocks so raw protocol tags never leak into rendered markdown.
 */
export function stripProtocolTags(text: string, opts?: { streaming?: boolean }): string {
  if (!text) return '';
  let out = text
    // Complete [CANVAS ...]...[/CANVAS]
    .replace(/\[CANVAS\b[^\]]*\][\s\S]*?\[\/CANVAS\]/gi, '')
    // Complete [FOLLOWUPS]...[/FOLLOWUPS] or XML <followups>...</followups>
    .replace(/\[FOLLOWUPS\][\s\S]*?\[\/FOLLOWUPS\]/gi, '')
    .replace(/<followups>[\s\S]*?<\/followups>/gi, '');

  if (opts?.streaming) {
    out = out
      .replace(/\[SEND_EMAIL\b[\s\S]*?\[\/SEND_EMAIL\]/gi, '')
      .replace(/\[SEND_EMAIL\b[\s\S]*$/gi, '')
      .replace(/\[CANVAS\b[\s\S]*$/gi, '')
      .replace(/\[FOLLOWUPS\][\s\S]*$/gi, '')
      .replace(/<followups>[\s\S]*$/gi, '');
  } else {
    out = out
      .replace(/\[CANVAS\b[\s\S]*$/gi, '')
      .replace(/\[FOLLOWUPS\][\s\S]*$/gi, '')
      .replace(/<followups>[\s\S]*$/gi, '');
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}
