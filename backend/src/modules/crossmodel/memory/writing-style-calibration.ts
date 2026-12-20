/**
 * Passive Writing-Style Calibration & User Writing Style Profile (Phase 3B / G14).
 *
 * Deterministically infers durable writing-style preferences from how a user
 * edits Digby's staged email drafts (`analyzeDraftEditStyle`), stores an
 * editable per-user style profile in `context-store` (`['writing-style', 'user', userId]`),
 * and formats a compact, fence-safe prompt block (`formatWritingStyleBlock`).
 *
 * Privacy & safety invariants:
 *   - `analyzeDraftEditStyle` NEVER copies raw draft/sent text, recipient names,
 *     emails, phone numbers, URLs, or secrets into emitted signals — every hint
 *     and suggested value comes from a bounded controlled vocabulary.
 *   - `saveUserWritingStyle` secret-scans every free-text field via
 *     `redactInboundSecrets` and refuses credential-shaped content.
 *   - Fail-open reads (`loadWritingStyleBlockForChat`) never throw or block a turn.
 */

import { createHash } from 'crypto';
import { storeDelete, storeGet, storeListNamespace, storePut } from './context-store';
import { redactInboundSecrets } from '../../digby/platform/secret-scan';
import { stripPgUnsafe } from './text-utils';
import {
  broadcastMemoryCacheInvalidation,
  registerMemoryCacheInvalidationListener,
} from './memory-cache-sync';

export type WritingStyleTone = 'direct' | 'warm' | 'formal';
export type WritingStyleConciseness = 'concise' | 'balanced' | 'detailed';
export type WritingStyleSignalKind =
  | 'greeting'
  | 'sign_off'
  | 'conciseness'
  | 'register'
  | 'structure';

export interface WritingStyleSignal {
  id: string;
  kind: WritingStyleSignalKind;
  hint: string;
  suggestedValue?: string;
  confidence: number;
  observedCount: number;
  lastObservedAt?: string;
}

export interface WritingStyleProfile {
  tone: WritingStyleTone | null;
  signOff: string;
  conciseness: WritingStyleConciseness | null;
  customNotes: string;
  learnedSignals: WritingStyleSignal[];
  updatedAt: string | null;
}

interface StoredWritingStyleProfile extends WritingStyleProfile {
  dismissedSignalIds?: string[];
}

export interface SaveWritingStyleInput {
  tone?: WritingStyleTone | null;
  signOff?: string;
  conciseness?: WritingStyleConciseness | null;
  customNotes?: string;
  dismissSignalIds?: string[];
  promoteSignalId?: string;
}

export type SaveWritingStyleResult =
  | { ok: true; profile: WritingStyleProfile }
  | { ok: false; reason: 'secret' | 'invalid'; message: string };

export const WRITING_STYLE_LIMITS = {
  signOffMaxChars: 120,
  customNotesMaxChars: 600,
  maxLearnedSignals: 12,
  maxDismissedSignalIds: 30,
  maxPromptChars: 900,
  maxSignalsPerEdit: 5,
} as const;

const VALID_TONES: ReadonlySet<string> = new Set<WritingStyleTone>(['direct', 'warm', 'formal']);
const VALID_CONCISENESS: ReadonlySet<string> = new Set<WritingStyleConciseness>(['concise', 'balanced', 'detailed']);

const CACHE_TTL_MS = 60_000;
const STYLE_CACHE_MAX_ENTRIES = 500;
const styleCache = new Map<string, { at: number; profile: WritingStyleProfile }>();
const userWriteQueues = new Map<string, Promise<unknown>>();

function setStyleCache(userId: string, entry: { at: number; profile: WritingStyleProfile }): void {
  if (styleCache.has(userId)) styleCache.delete(userId);
  styleCache.set(userId, entry);
  while (styleCache.size > STYLE_CACHE_MAX_ENTRIES) {
    const oldest = styleCache.keys().next().value;
    if (oldest === undefined) break;
    styleCache.delete(oldest);
  }
}

function serializeUserWrite<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = userWriteQueues.get(userId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  // Swallow rejection on the queued tail so a failed write never leaks an
  // unhandledRejection while `next` still propagates the error to its caller.
  const cleanup = next.then(() => undefined, () => undefined).finally(() => {
    if (userWriteQueues.get(userId) === cleanup) userWriteQueues.delete(userId);
  });
  userWriteQueues.set(userId, cleanup);
  return next;
}

export function clearWritingStyleCache(): void {
  styleCache.clear();
}

registerMemoryCacheInvalidationListener('style', (userId) => {
  styleCache.delete(userId);
});

export function invalidateWritingStyleCacheForUser(userId: string): void {
  if (!userId) return;
  styleCache.delete(userId);
  broadcastMemoryCacheInvalidation('style', userId);
}

function ns(userId: string): string[] {
  return ['writing-style', 'user', userId];
}

function emptyProfile(): WritingStyleProfile {
  return {
    tone: null,
    signOff: '',
    conciseness: null,
    customNotes: '',
    learnedSignals: [],
    updatedAt: null,
  };
}

/** Neutralize NUL bytes, lone UTF-16 surrogates, control chars, and markdown fences while keeping clean single/multi-line text. */
function sanitizeStyleText(raw: string, maxChars: number, allowNewlines = false): string {
  const noNul = stripPgUnsafe(String(raw || '')).replace(/```+/g, "'");
  if (allowNewlines) {
    const sliced = noNul
      .replace(/\r\n?/g, '\n')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, maxChars);
    return stripPgUnsafe(sliced);
  }
  const sliced = noNul
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxChars);
  return stripPgUnsafe(sliced);
}

export function writingStyleContainsSecret(text: string): boolean {
  if (!text) return false;
  try {
    return redactInboundSecrets(text) !== text;
  } catch {
    return false;
  }
}

// ── Deterministic Draft-Edit Style Analyzer ──────────────────────────────────

function countWords(text: string): number {
  const matches = text.match(/[A-Za-z0-9À-ÿ']+/g);
  return matches ? matches.length : 0;
}

function nonEmptyLines(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

type GreetingStyle = 'formal' | 'casual' | 'neutral' | 'none';

const FORMAL_GREETING_RE =
  /^(?:dear\b|to whom it may concern\b|good\s+(?:morning|afternoon|evening)\b|greetings\b|hello\s+(?:mr\.?|mrs\.?|ms\.?|dr\.?|prof\.?)\b)/i;
const CASUAL_GREETING_RE = /^(?:hey\b|hi\b|hiya\b|yo\b|morning\b|afternoon\b)/i;
const NEUTRAL_GREETING_RE = /^hello\b/i;

function detectGreetingStyle(lines: string[]): GreetingStyle {
  if (!lines.length) return 'none';
  const first = lines[0];
  if (first.length > 80) return 'none';
  if (FORMAL_GREETING_RE.test(first)) return 'formal';
  if (CASUAL_GREETING_RE.test(first)) return 'casual';
  if (NEUTRAL_GREETING_RE.test(first)) return 'neutral';
  return 'none';
}

/**
 * Controlled closing vocabulary — only generic salutation phrases are ever
 * extracted, so a user's personal name, title, or contact block on following
 * lines is NEVER copied into a signal.
 */
const KNOWN_SIGN_OFFS: ReadonlyArray<{ pattern: RegExp; canonical: string }> = [
  { pattern: /^best\s+regards\s*[,!]?$/i, canonical: 'Best regards,' },
  { pattern: /^kind\s+regards\s*[,!]?$/i, canonical: 'Kind regards,' },
  { pattern: /^warm\s+regards\s*[,!]?$/i, canonical: 'Warm regards,' },
  { pattern: /^with\s+regards\s*[,!]?$/i, canonical: 'Regards,' },
  { pattern: /^regards\s*[,!]?$/i, canonical: 'Regards,' },
  { pattern: /^sincerely\s*[,!]?$/i, canonical: 'Sincerely,' },
  { pattern: /^respectfully\s*[,!]?$/i, canonical: 'Respectfully,' },
  { pattern: /^thanks\s+so\s+much\s*[,!]?$/i, canonical: 'Thanks so much,' },
  { pattern: /^many\s+thanks\s*[,!]?$/i, canonical: 'Many thanks,' },
  { pattern: /^thank\s+you\s*[,!]?$/i, canonical: 'Thank you,' },
  { pattern: /^thanks\s*[,!]?$/i, canonical: 'Thanks,' },
  { pattern: /^cheers\s*[,!]?$/i, canonical: 'Cheers,' },
  { pattern: /^all\s+the\s+best\s*[,!]?$/i, canonical: 'All the best,' },
  { pattern: /^warmly\s*[,!]?$/i, canonical: 'Warmly,' },
  { pattern: /^best\s*[,!]?$/i, canonical: 'Best,' },
  { pattern: /^talk\s+soon\s*[,!]?$/i, canonical: 'Talk soon,' },
  { pattern: /^take\s+care\s*[,!]?$/i, canonical: 'Take care,' },
];

function detectSignOff(lines: string[]): string | null {
  if (!lines.length) return null;
  // Inspect only the last 3 lines (handles "Thanks,\nAlex" and "Cheers,\nAlex\nCTO")
  const tail = lines.slice(-3);
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    // Strip an inline single trailing dash/name ONLY if separated by comma? No: match standalone
    // closing phrases or "Thanks, <name>" where we strictly return the canonical phrase only!
    for (const entry of KNOWN_SIGN_OFFS) {
      if (entry.pattern.test(line)) return entry.canonical;
    }
    // Also catch "Thanks, Alex" / "Cheers, Sam" without copying the name
    const inlineMatch = line.match(
      /^(best\s+regards|kind\s+regards|warm\s+regards|regards|sincerely|respectfully|thanks\s+so\s+much|many\s+thanks|thank\s+you|thanks|cheers|all\s+the\s+best|warmly|best|talk\s+soon|take\s+care)\s*,\s*[^\n]{1,40}$/i,
    );
    if (inlineMatch) {
      const phrase = inlineMatch[1];
      for (const entry of KNOWN_SIGN_OFFS) {
        if (entry.pattern.test(phrase)) return entry.canonical;
      }
    }
  }
  return null;
}

const FORMAL_MARKERS: ReadonlyArray<RegExp> = [
  /\bdear\b/i,
  /\bsincerely\b/i,
  /\bbest\s+regards\b/i,
  /\bkind\s+regards\b/i,
  /\bplease\s+do\s+not\s+hesitate\b/i,
  /\bi\s+would\s+like\s+to\b/i,
  /\bi\s+am\s+writing\s+to\b/i,
  /\bfurthermore\b/i,
  /\bmoreover\b/i,
  /\bpursuant\b/i,
  /\baccordingly\b/i,
  /\bat\s+your\s+earliest\s+convenience\b/i,
  /\bkindly\b/i,
  /\bdo\s+not\b/i,
  /\bcannot\b/i,
  /\bwill\s+not\b/i,
  /\bwould\s+not\b/i,
  /\bwe\s+are\s+pleased\s+to\b/i,
];

const CASUAL_MARKERS: ReadonlyArray<RegExp> = [
  /\b(?:hey|hiya)\b/i,
  /^hi\b/im,
  /\bcheers\b/i,
  /\bthanks\b/i,
  /\bsounds\s+good\b/i,
  /\bhappy\s+to\b/i,
  /\bquick\s+(?:note|question|update)\b/i,
  /\bno\s+worries\b/i,
  /\b(?:don't|can't|won't|i'm|we're|you're|let's|that's|it's|i'd|i'll|we'll|doesn't|isn't|haven't)\b/i,
];

function scoreMarkers(text: string, patterns: ReadonlyArray<RegExp>): number {
  let score = 0;
  for (const re of patterns) {
    if (re.test(text)) score += 1;
  }
  return score;
}

function countBulletLines(lines: string[]): number {
  return lines.filter((l) => /^(?:[-*•–—]|\d+[.)])\s+\S/.test(l)).length;
}

/**
 * Deterministically detect durable writing-style preferences from how a user
 * edited a staged draft before sending.
 *
 * Pure function — never touches storage or network, never leaks private names
 * or secrets into the returned hints.
 */
export function analyzeDraftEditStyle(draft: string, sent: string): WritingStyleSignal[] {
  const rawDraft = String(draft || '').trim();
  const rawSent = String(sent || '').trim();
  if (!rawDraft || !rawSent) return [];

  const normDraft = rawDraft.replace(/\s+/g, ' ');
  const normSent = rawSent.replace(/\s+/g, ' ');
  if (normDraft === normSent) return [];

  const signals: WritingStyleSignal[] = [];
  const draftLines = nonEmptyLines(rawDraft);
  const sentLines = nonEmptyLines(rawSent);
  const draftWords = countWords(rawDraft);
  const sentWords = countWords(rawSent);

  // 1. Conciseness / length preference (trimmed >= 35%)
  if (draftWords >= 20 && sentWords >= 4) {
    const trimRatio = (draftWords - sentWords) / draftWords;
    if (trimRatio >= 0.35) {
      signals.push({
        id: 'conciseness:shorter',
        kind: 'conciseness',
        hint: 'Prefers concise messages (consistently trims drafts by 35%+)',
        suggestedValue: 'concise',
        confidence: trimRatio >= 0.5 ? 0.9 : 0.84,
        observedCount: 1,
      });
    } else if (sentWords >= Math.ceil(draftWords * 1.6) && sentWords - draftWords >= 25) {
      signals.push({
        id: 'conciseness:detailed',
        kind: 'conciseness',
        hint: 'Prefers fuller context and detail in outgoing drafts',
        suggestedValue: 'detailed',
        confidence: 0.75,
        observedCount: 1,
      });
    }
  }

  // 2. Greeting preference
  const draftGreeting = detectGreetingStyle(draftLines);
  const sentGreeting = detectGreetingStyle(sentLines);
  if (draftGreeting !== sentGreeting) {
    if (draftGreeting === 'formal' && sentGreeting === 'casual') {
      signals.push({
        id: 'greeting:casual',
        kind: 'greeting',
        hint: 'Prefers casual greetings ("Hi" / "Hey") over formal salutations',
        suggestedValue: 'casual',
        confidence: 0.85,
        observedCount: 1,
      });
    } else if ((draftGreeting === 'formal' || draftGreeting === 'casual' || draftGreeting === 'neutral') && sentGreeting === 'none') {
      signals.push({
        id: 'greeting:none',
        kind: 'greeting',
        hint: 'Prefers jumping straight to the point without an opening greeting',
        suggestedValue: 'none',
        confidence: 0.78,
        observedCount: 1,
      });
    } else if ((draftGreeting === 'casual' || draftGreeting === 'none' || draftGreeting === 'neutral') && sentGreeting === 'formal') {
      signals.push({
        id: 'greeting:formal',
        kind: 'greeting',
        hint: 'Prefers formal greetings (e.g. "Dear")',
        suggestedValue: 'formal',
        confidence: 0.84,
        observedCount: 1,
      });
    }
  }

  // 3. Sign-off preference (strict generic phrase allowlist — never leaks names)
  const draftSignOff = detectSignOff(draftLines);
  const sentSignOff = detectSignOff(sentLines);
  if (draftSignOff !== sentSignOff) {
    if (sentSignOff) {
      const slug = sentSignOff.toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_+|_+$/g, '');
      signals.push({
        id: `sign_off:${slug}`,
        kind: 'sign_off',
        hint: `Prefers "${sentSignOff}" as default email sign-off`,
        suggestedValue: sentSignOff,
        confidence: 0.88,
        observedCount: 1,
      });
    } else if (draftSignOff) {
      signals.push({
        id: 'sign_off:none',
        kind: 'sign_off',
        hint: 'Prefers omitting formal email sign-offs',
        suggestedValue: '',
        confidence: 0.76,
        observedCount: 1,
      });
    }
  }

  // 4. Register preference (casual vs formal)
  const draftFormal = scoreMarkers(rawDraft, FORMAL_MARKERS);
  const draftCasual = scoreMarkers(rawDraft, CASUAL_MARKERS);
  const sentFormal = scoreMarkers(rawSent, FORMAL_MARKERS);
  const sentCasual = scoreMarkers(rawSent, CASUAL_MARKERS);
  const registerDelta = (sentCasual - sentFormal) - (draftCasual - draftFormal);
  if (draftFormal >= 2 && registerDelta >= 2) {
    signals.push({
      id: 'register:casual',
      kind: 'register',
      hint: 'Prefers a relaxed, conversational register over stiff formal phrasing',
      suggestedValue: 'warm',
      confidence: 0.82,
      observedCount: 1,
    });
  } else if (sentFormal >= 2 && registerDelta <= -2) {
    signals.push({
      id: 'register:formal',
      kind: 'register',
      hint: 'Prefers a polished, formal register',
      suggestedValue: 'formal',
      confidence: 0.82,
      observedCount: 1,
    });
  }

  // 5. Structure preference (bullets vs prose paragraphs)
  const draftBullets = countBulletLines(draftLines);
  const sentBullets = countBulletLines(sentLines);
  if (draftBullets === 0 && sentBullets >= 2) {
    signals.push({
      id: 'structure:bullets',
      kind: 'structure',
      hint: 'Prefers scannable bullet points over dense paragraphs',
      suggestedValue: 'bullets',
      confidence: 0.85,
      observedCount: 1,
    });
  } else if (draftBullets >= 2 && sentBullets === 0 && sentWords >= 12) {
    signals.push({
      id: 'structure:paragraphs',
      kind: 'structure',
      hint: 'Prefers short prose paragraphs over bullet lists',
      suggestedValue: 'paragraphs',
      confidence: 0.8,
      observedCount: 1,
    });
  }

  return signals.slice(0, WRITING_STYLE_LIMITS.maxSignalsPerEdit);
}

// ── Persistence (`context-store`: ['writing-style', 'user', userId]) ─────────

function normalizeSignal(raw: unknown): WritingStyleSignal | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = sanitizeStyleText(String(r.id || ''), 64);
  const hint = sanitizeStyleText(String(r.hint || ''), 180);
  const kind = String(r.kind || '') as WritingStyleSignalKind;
  if (!id || !hint) return null;
  if (!['greeting', 'sign_off', 'conciseness', 'register', 'structure'].includes(kind)) return null;
  if (writingStyleContainsSecret(hint)) return null;
  const suggestedValue = typeof r.suggestedValue === 'string'
    ? sanitizeStyleText(r.suggestedValue, 80)
    : undefined;
  if (suggestedValue && writingStyleContainsSecret(suggestedValue)) return null;
  const confidence = Number.isFinite(Number(r.confidence))
    ? Math.max(0.1, Math.min(1, Number(r.confidence)))
    : 0.8;
  const observedCount = Number.isFinite(Number(r.observedCount))
    ? Math.max(1, Math.floor(Number(r.observedCount)))
    : 1;
  const lastObservedAt = typeof r.lastObservedAt === 'string' && r.lastObservedAt.trim()
    ? stripPgUnsafe(r.lastObservedAt.trim().slice(0, 40))
    : undefined;
  return {
    id,
    kind,
    hint,
    ...(suggestedValue !== undefined ? { suggestedValue } : {}),
    confidence,
    observedCount,
    ...(lastObservedAt ? { lastObservedAt } : {}),
  };
}

function normalizeStoredProfile(raw: StoredWritingStyleProfile | null | undefined): {
  profile: WritingStyleProfile;
  dismissedSignalIds: string[];
} {
  if (!raw || typeof raw !== 'object') {
    return { profile: emptyProfile(), dismissedSignalIds: [] };
  }
  const tone = typeof raw.tone === 'string' && VALID_TONES.has(raw.tone) ? (raw.tone as WritingStyleTone) : null;
  const conciseness = typeof raw.conciseness === 'string' && VALID_CONCISENESS.has(raw.conciseness)
    ? (raw.conciseness as WritingStyleConciseness)
    : null;
  const signOff = typeof raw.signOff === 'string'
    ? sanitizeStyleText(raw.signOff, WRITING_STYLE_LIMITS.signOffMaxChars, true)
    : '';
  const customNotes = typeof raw.customNotes === 'string'
    ? sanitizeStyleText(raw.customNotes, WRITING_STYLE_LIMITS.customNotesMaxChars, true)
    : '';
  const learnedSignals = Array.isArray(raw.learnedSignals)
    ? raw.learnedSignals
        .map(normalizeSignal)
        .filter((s): s is WritingStyleSignal => !!s)
        .slice(0, WRITING_STYLE_LIMITS.maxLearnedSignals)
    : [];
  const dismissedSignalIds = Array.isArray(raw.dismissedSignalIds)
    ? [...new Set(raw.dismissedSignalIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))]
        .slice(0, WRITING_STYLE_LIMITS.maxDismissedSignalIds)
    : [];
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt : null;
  return {
    profile: { tone, signOff, conciseness, customNotes, learnedSignals, updatedAt },
    dismissedSignalIds,
  };
}

export async function getUserWritingStyle(
  userId: string,
  opts: { bypassCache?: boolean } = {},
): Promise<WritingStyleProfile> {
  if (!userId) return emptyProfile();
  const now = Date.now();
  const cached = !opts.bypassCache ? styleCache.get(userId) : undefined;
  if (cached) {
    if (now - cached.at < CACHE_TTL_MS) return cached.profile;
    styleCache.delete(userId);
  }
  let stored: StoredWritingStyleProfile | null;
  try {
    stored = await storeGet<StoredWritingStyleProfile>(ns(userId), 'profile');
  } catch {
    // Transient read error: fail open WITHOUT poisoning the 60s cache with an empty profile.
    return emptyProfile();
  }
  const { profile } = normalizeStoredProfile(stored);
  setStyleCache(userId, { at: now, profile });
  return profile;
}

function applyPromotedSignal(profile: WritingStyleProfile, signal: WritingStyleSignal): WritingStyleProfile {
  const next = { ...profile };
  if (signal.kind === 'conciseness' && signal.suggestedValue && VALID_CONCISENESS.has(signal.suggestedValue)) {
    next.conciseness = signal.suggestedValue as WritingStyleConciseness;
    return next;
  }
  if (signal.kind === 'register' && signal.suggestedValue && VALID_TONES.has(signal.suggestedValue)) {
    next.tone = signal.suggestedValue as WritingStyleTone;
    return next;
  }
  if (signal.kind === 'sign_off' && typeof signal.suggestedValue === 'string') {
    next.signOff = sanitizeStyleText(signal.suggestedValue, WRITING_STYLE_LIMITS.signOffMaxChars, true);
    return next;
  }
  // Greeting / structure / generic hints append cleanly into customNotes (deduped)
  const existingLower = next.customNotes.toLowerCase();
  if (!existingLower.includes(signal.hint.toLowerCase())) {
    const joined = next.customNotes ? `${next.customNotes}\n${signal.hint}` : signal.hint;
    next.customNotes = sanitizeStyleText(joined, WRITING_STYLE_LIMITS.customNotesMaxChars, true);
  }
  return next;
}

export async function saveUserWritingStyle(
  userId: string,
  input: SaveWritingStyleInput,
): Promise<SaveWritingStyleResult> {
  if (!userId) {
    return { ok: false, reason: 'invalid', message: 'User ID is required.' };
  }

  return serializeUserWrite(userId, async () => {
    // Never swallow a transient storeGet failure as null — doing so would merge
    // a partial edit onto an empty profile and erase all saved preferences/signals.
    const stored = await storeGet<StoredWritingStyleProfile>(ns(userId), 'profile');
    const current = normalizeStoredProfile(stored);

    let nextTone = current.profile.tone;
    if (input.tone !== undefined) {
      if (input.tone === null) {
        nextTone = null;
      } else if (VALID_TONES.has(input.tone)) {
        nextTone = input.tone;
      } else {
        return { ok: false, reason: 'invalid', message: 'Tone must be direct, warm, or formal.' };
      }
    }

    let nextConciseness = current.profile.conciseness;
    if (input.conciseness !== undefined) {
      if (input.conciseness === null) {
        nextConciseness = null;
      } else if (VALID_CONCISENESS.has(input.conciseness)) {
        nextConciseness = input.conciseness;
      } else {
        return { ok: false, reason: 'invalid', message: 'Preferred length must be concise, balanced, or detailed.' };
      }
    }

    const nextSignOff = input.signOff !== undefined
      ? sanitizeStyleText(input.signOff, WRITING_STYLE_LIMITS.signOffMaxChars, true)
      : current.profile.signOff;

    const nextCustomNotes = input.customNotes !== undefined
      ? sanitizeStyleText(input.customNotes, WRITING_STYLE_LIMITS.customNotesMaxChars, true)
      : current.profile.customNotes;

    if (writingStyleContainsSecret(`${nextSignOff}\n${nextCustomNotes}`)) {
      return {
        ok: false,
        reason: 'secret',
        message: 'Refused: writing style appears to contain a credential or secret.',
      };
    }

    let nextSignals = [...current.profile.learnedSignals];
    const dismissedSet = new Set(current.dismissedSignalIds);

    if (Array.isArray(input.dismissSignalIds) && input.dismissSignalIds.length > 0) {
      const toDismiss = new Set(
        input.dismissSignalIds
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean),
      );
      nextSignals = nextSignals.filter((s) => !toDismiss.has(s.id));
      for (const id of toDismiss) dismissedSet.add(id);
    }

    let nextProfile: WritingStyleProfile = {
      tone: nextTone,
      signOff: nextSignOff,
      conciseness: nextConciseness,
      customNotes: nextCustomNotes,
      learnedSignals: nextSignals,
      updatedAt: new Date().toISOString(),
    };

    if (typeof input.promoteSignalId === 'string' && input.promoteSignalId.trim()) {
      const targetId = input.promoteSignalId.trim();
      const match = nextSignals.find((s) => s.id === targetId);
      if (match) {
        nextProfile = applyPromotedSignal(nextProfile, match);
        nextProfile.learnedSignals = nextSignals.filter((s) => s.id !== targetId);
      }
    }

    const payload: StoredWritingStyleProfile = {
      ...nextProfile,
      dismissedSignalIds: [...dismissedSet].slice(-WRITING_STYLE_LIMITS.maxDismissedSignalIds),
    };

    await storePut(ns(userId), 'profile', payload as unknown as Record<string, unknown>);
    setStyleCache(userId, { at: Date.now(), profile: nextProfile });
    broadcastMemoryCacheInvalidation('style', userId);
    return { ok: true, profile: nextProfile };
  });
}

/**
 * Passive calibration hook: analyze a draft→sent edit and merge any newly
 * observed signals into the user's writing-style profile (respecting dismissals).
 * Fail-open — never throws.
 */
export async function recordDraftEditStyle(
  userId: string,
  draft: string,
  sent: string,
): Promise<WritingStyleSignal[]> {
  if (!userId) return [];
  const detected = analyzeDraftEditStyle(draft, sent);
  if (!detected.length) return [];

  return serializeUserWrite(userId, async () => {
    try {
      // Never catch storeGet to null: a transient read error must abort the passive
      // calibration instead of overwriting the user's saved style profile.
      const stored = await storeGet<StoredWritingStyleProfile>(ns(userId), 'profile');
      const { profile, dismissedSignalIds } = normalizeStoredProfile(stored);
      const dismissed = new Set(dismissedSignalIds);
      const nowIso = new Date().toISOString();

      const byId = new Map<string, WritingStyleSignal>(profile.learnedSignals.map((s) => [s.id, { ...s }]));
      const applied: WritingStyleSignal[] = [];

      for (const sig of detected) {
        if (dismissed.has(sig.id)) continue;
        const existing = byId.get(sig.id);
        if (existing) {
          const merged: WritingStyleSignal = {
            ...existing,
            observedCount: existing.observedCount + 1,
            confidence: Math.min(0.98, Math.max(existing.confidence, sig.confidence) + 0.04),
            lastObservedAt: nowIso,
          };
          byId.set(sig.id, merged);
          applied.push(merged);
        } else {
          const fresh: WritingStyleSignal = { ...sig, lastObservedAt: nowIso };
          byId.set(sig.id, fresh);
          applied.push(fresh);
        }
      }

      if (!applied.length) return [];

      const mergedList = [...byId.values()]
        .sort((a, b) => (b.observedCount - a.observedCount) || (b.confidence - a.confidence))
        .slice(0, WRITING_STYLE_LIMITS.maxLearnedSignals);

      const nextProfile: WritingStyleProfile = {
        ...profile,
        learnedSignals: mergedList,
        updatedAt: nowIso,
      };

      await storePut(ns(userId), 'profile', {
        ...nextProfile,
        dismissedSignalIds,
      } as unknown as Record<string, unknown>);
      setStyleCache(userId, { at: Date.now(), profile: nextProfile });
      broadcastMemoryCacheInvalidation('style', userId);
      return applied;
    } catch {
      return [];
    }
  });
}

/**
 * Forget-cascade helper: scrub any signOff, customNotes lines/clauses, or
 * learnedSignals that match a forgotten fact predicate and invalidate the
 * writing-style cache across instances. Fail-open — never throws.
 */
export async function scrubWritingStyleAgainstKeywords(
  userId: string,
  predicate: (text: string) => boolean,
): Promise<boolean> {
  if (!userId || typeof predicate !== 'function') return false;
  return serializeUserWrite(userId, async () => {
    try {
      const stored = await storeGet<StoredWritingStyleProfile>(ns(userId), 'profile');
      if (!stored) return false;
      const { profile, dismissedSignalIds } = normalizeStoredProfile(stored);
      let changed = false;

      let nextSignOff = profile.signOff;
      if (nextSignOff && predicate(nextSignOff)) {
        nextSignOff = '';
        changed = true;
      }

      let nextNotes = profile.customNotes;
      if (nextNotes) {
        const keptLines = nextNotes
          .split(/\r?\n/)
          .map((line) => {
            if (!line.trim()) return '';
            const clauses = line.split(/(?<=[.!?;])\s+/).filter((c) => !predicate(c));
            return clauses.join(' ').trim();
          })
          .filter(Boolean);
        const joined = keptLines.join('\n').trim();
        if (joined !== nextNotes.trim()) {
          nextNotes = joined;
          changed = true;
        }
      }

      const nextSignals = profile.learnedSignals.filter(
        (s) => !predicate(`${s.hint} ${s.suggestedValue ?? ''}`),
      );
      if (nextSignals.length !== profile.learnedSignals.length) {
        changed = true;
      }

      if (!changed) return false;

      const nextProfile: WritingStyleProfile = {
        ...profile,
        signOff: nextSignOff,
        customNotes: nextNotes,
        learnedSignals: nextSignals,
        updatedAt: new Date().toISOString(),
      };
      await storePut(ns(userId), 'profile', {
        ...nextProfile,
        dismissedSignalIds,
      } as unknown as Record<string, unknown>);
      setStyleCache(userId, { at: Date.now(), profile: nextProfile });
      broadcastMemoryCacheInvalidation('style', userId);
      return true;
    } catch {
      return false;
    }
  });
}

// ── Prompt Block Formatter ───────────────────────────────────────────────────

const TONE_LABELS: Record<WritingStyleTone, string> = {
  direct: 'Direct & crisp',
  warm: 'Warm & conversational',
  formal: 'Formal & polished',
};

const CONCISENESS_LABELS: Record<WritingStyleConciseness, string> = {
  concise: 'Concise & brief',
  balanced: 'Balanced detail',
  detailed: 'Thorough & detailed',
};

/**
 * Render a user's Writing Style profile into a compact, fence-safe block
 * suitable for injection into chat/drafting system prompts.
 * Returns `''` when no style preference or learned signal is set.
 */
export function formatWritingStyleBlock(profile: WritingStyleProfile | null | undefined): string {
  if (!profile) return '';

  const lines: string[] = [];
  if (profile.tone && VALID_TONES.has(profile.tone)) {
    lines.push(`- Preferred tone: ${TONE_LABELS[profile.tone]}`);
  }
  if (profile.conciseness && VALID_CONCISENESS.has(profile.conciseness)) {
    lines.push(`- Preferred length: ${CONCISENESS_LABELS[profile.conciseness]}`);
  }
  const signOff = sanitizeStyleText(profile.signOff || '', WRITING_STYLE_LIMITS.signOffMaxChars, false);
  if (signOff && !writingStyleContainsSecret(signOff)) {
    lines.push(`- Default email sign-off: ${signOff}`);
  }
  const notes = sanitizeStyleText(profile.customNotes || '', WRITING_STYLE_LIMITS.customNotesMaxChars, false);
  if (notes && !writingStyleContainsSecret(notes)) {
    lines.push(`- Style notes: ${notes}`);
  }
  const signals = Array.isArray(profile.learnedSignals)
    ? profile.learnedSignals
        .map(normalizeSignal)
        .filter((s): s is WritingStyleSignal => !!s)
        .slice(0, 4)
    : [];
  if (signals.length > 0) {
    lines.push(`- Observed draft-edit patterns: ${signals.map((s) => s.hint).join('; ')}`);
  }

  if (!lines.length) return '';

  const header = '[USER WRITING STYLE — apply when drafting emails, messages, and replies unless the user requests otherwise]';
  const footer = '[/USER WRITING STYLE]';
  const out = [header];
  let chars = header.length + footer.length + 2;
  for (const line of lines) {
    if (chars + line.length + 1 > WRITING_STYLE_LIMITS.maxPromptChars) break;
    out.push(line);
    chars += line.length + 1;
  }
  if (out.length <= 1) return '';
  out.push(footer);
  return out.join('\n');
}

/**
 * Load and format a user's active writing-style prompt block. Fail-open to `''`.
 */
export async function loadWritingStyleBlockForChat(userId: string): Promise<string> {
  if (!userId) return '';
  try {
    const profile = await getUserWritingStyle(userId);
    return formatWritingStyleBlock(profile);
  } catch {
    return '';
  }
}

// ── Staged Draft Baselines & Automatic Passive Calibration (Wave 1B · B6) ────

export const DRAFT_BASELINE_NAMESPACE_PREFIX = 'writing-style-draft-baselines' as const;

export const DRAFT_BASELINE_LIMITS = {
  maxPerUser: 40,
  draftIdMaxChars: 120,
  subjectMaxChars: 200,
  bodyExcerptMaxChars: 4_000,
  ttlMs: 30 * 24 * 60 * 60 * 1000, // 30 days
} as const;

export type DraftBaselineProvider = 'google' | 'microsoft' | 'meeting' | 'other';

export interface DraftStyleBaseline {
  draftId: string;
  subject: string;
  normalizedSubject: string;
  bodyExcerpt: string;
  provider?: DraftBaselineProvider;
  createdAt: string;
  calibratedAt?: string | null;
}

export function draftBaselinesNamespace(userId: string): string[] {
  return [DRAFT_BASELINE_NAMESPACE_PREFIX, 'user', userId];
}

/** Normalize an email subject for matching staged drafts against sent/updated mail. Pure. */
export function normalizeDraftSubject(subject: string | null | undefined): string {
  return String(subject ?? '')
    .trim()
    .replace(/^(?:(?:re|fwd|fw)\s*:\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function sanitizeDraftIdRaw(draftId: string | null | undefined): string {
  const cleaned = stripPgUnsafe(String(draftId ?? ''))
    .trim()
    .replace(/[\u0000-\u001f\u007f]+/g, '')
    .slice(0, DRAFT_BASELINE_LIMITS.draftIdMaxChars);
  return stripPgUnsafe(cleaned);
}

function sanitizeDraftBaselineKey(draftId: string | null | undefined, normalizedSubject: string, bodyExcerpt: string): string {
  const cleaned = sanitizeDraftIdRaw(draftId);
  if (cleaned) return cleaned;
  const seed = normalizedSubject || bodyExcerpt.slice(0, 160);
  const digest = createHash('sha256').update(seed).digest('hex').slice(0, 16);
  return `subj_${digest}`;
}

/**
 * Persist a small bounded baseline when Digby stages an email draft
 * (`gmail_create_draft`, `outlook_create_draft` / `ms_create_draft`, meeting
 * follow-through, or proactive follow-up). Redacts secrets before storage,
 * enforces a 30-day TTL and per-user cap (`maxPerUser: 40`). Fail-open.
 */
export async function recordStagedDraftBaseline(input: {
  userId: string;
  draftId?: string | null;
  subject?: string | null;
  body: string;
  provider?: DraftBaselineProvider;
  now?: Date;
}): Promise<DraftStyleBaseline | null> {
  if (!input.userId || !String(input.userId).trim()) return null;
  const rawBody = String(input.body ?? '').trim();
  if (rawBody.length < 10) return null;

  try {
    const now = input.now ?? new Date();
    const subject = sanitizeStyleText(
      redactInboundSecrets(String(input.subject ?? '')),
      DRAFT_BASELINE_LIMITS.subjectMaxChars,
      false,
    );
    const normalizedSubject = normalizeDraftSubject(subject);
    const bodyExcerpt = sanitizeStyleText(
      redactInboundSecrets(rawBody),
      DRAFT_BASELINE_LIMITS.bodyExcerptMaxChars,
      true,
    );
    if (bodyExcerpt.length < 10) return null;

    const key = sanitizeDraftBaselineKey(input.draftId, normalizedSubject, bodyExcerpt);
    const baseline: DraftStyleBaseline = {
      draftId: key,
      subject,
      normalizedSubject,
      bodyExcerpt,
      ...(input.provider ? { provider: input.provider } : {}),
      createdAt: now.toISOString(),
      calibratedAt: null,
    };

    const namespace = draftBaselinesNamespace(input.userId);
    await storePut(namespace, key, baseline as unknown as Record<string, unknown>, {
      ttlMs: DRAFT_BASELINE_LIMITS.ttlMs,
    });

    // Best-effort per-user cap enforcement (prune oldest entries beyond maxPerUser).
    try {
      const rows = await storeListNamespace<DraftStyleBaseline>(namespace, {
        limit: DRAFT_BASELINE_LIMITS.maxPerUser + 20,
      });
      if (rows.length > DRAFT_BASELINE_LIMITS.maxPerUser) {
        const overflow = rows.length - DRAFT_BASELINE_LIMITS.maxPerUser;
        const toDrop = rows
          .filter((r) => r.key !== key)
          .slice(0, overflow);
        await Promise.allSettled(toDrop.map((r) => storeDelete(namespace, r.key)));
      }
    } catch { /* pruning is best-effort */ }

    return baseline;
  } catch {
    return null;
  }
}

/**
 * Compare an edited/sent email body against a previously staged draft baseline
 * (matched by exact `draftId` first, then by normalized subject) and passively
 * calibrate the user's writing-style profile via `recordDraftEditStyle`.
 * Unchanged sends produce zero style drift. Fail-open — never throws.
 */
export async function calibrateStyleFromDraftEditOrSend(input: {
  userId: string;
  draftId?: string | null;
  subject?: string | null;
  editedBody?: string | null;
  consumeBaseline?: boolean;
  now?: Date;
}): Promise<WritingStyleSignal[]> {
  if (!input.userId || !String(input.userId).trim()) return [];
  const editedText = String(input.editedBody ?? '').trim();
  if (editedText.length < 4) return [];

  try {
    const namespace = draftBaselinesNamespace(input.userId);
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    let matchedKey: string | null = null;
    let baseline: DraftStyleBaseline | null = null;

    const cleanDraftId = sanitizeDraftIdRaw(input.draftId);
    if (cleanDraftId) {
      const direct = await storeGet<DraftStyleBaseline>(namespace, cleanDraftId).catch(() => null);
      if (direct && typeof direct.bodyExcerpt === 'string' && direct.bodyExcerpt.trim()) {
        matchedKey = cleanDraftId;
        baseline = direct;
      }
    }

    if (!baseline) {
      const targetSubj = normalizeDraftSubject(input.subject);
      if (targetSubj.length >= 4) {
        const rows = await storeListNamespace<DraftStyleBaseline>(namespace, {
          limit: DRAFT_BASELINE_LIMITS.maxPerUser + 20,
        }).catch(() => []);
        // Pick the most recent uncalibrated baseline matching this normalized subject.
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i];
          const val = row.value;
          if (!val || typeof val.bodyExcerpt !== 'string' || !val.bodyExcerpt.trim()) continue;
          if (val.calibratedAt) continue;
          const rowSubj = val.normalizedSubject || normalizeDraftSubject(val.subject);
          if (rowSubj === targetSubj) {
            matchedKey = row.key;
            baseline = val;
            break;
          }
        }
      }
    }

    if (!baseline || !matchedKey) return [];
    if (baseline.calibratedAt) return [];

    const applied = await recordDraftEditStyle(input.userId, baseline.bodyExcerpt, editedText);

    const nextBaseline: DraftStyleBaseline = input.consumeBaseline
      ? { ...baseline, calibratedAt: nowIso }
      : {
          ...baseline,
          bodyExcerpt: sanitizeStyleText(
            redactInboundSecrets(editedText),
            DRAFT_BASELINE_LIMITS.bodyExcerptMaxChars,
            true,
          ),
        };
    await storePut(namespace, matchedKey, nextBaseline as unknown as Record<string, unknown>, {
      ttlMs: DRAFT_BASELINE_LIMITS.ttlMs,
    }).catch(() => undefined);

    return applied;
  } catch {
    return [];
  }
}

export interface SentMailCalibrationSummary {
  matched: number;
  signalsApplied: number;
  matchedSubjects: Set<string>;
}

/**
 * Proactive sent-mail pass hook: compare recently sent emails against any
 * uncalibrated staged draft baselines for `userId` and passively calibrate the
 * user's writing style when the user edited a staged draft before sending.
 * Each matched baseline is marked `calibratedAt` so subsequent passes never
 * double-count it. Fail-open — never throws.
 */
export async function calibrateStyleFromSentMails(input: {
  userId: string;
  sentMails: ReadonlyArray<{
    subject?: string | null;
    body?: string | null;
    snippet?: string | null;
    date?: Date | null;
  }>;
  now?: Date;
}): Promise<SentMailCalibrationSummary> {
  const empty: SentMailCalibrationSummary = { matched: 0, signalsApplied: 0, matchedSubjects: new Set() };
  if (!input.userId || !input.sentMails.length) return empty;

  try {
    const namespace = draftBaselinesNamespace(input.userId);
    const rows = await storeListNamespace<DraftStyleBaseline>(namespace, {
      limit: DRAFT_BASELINE_LIMITS.maxPerUser + 20,
    }).catch(() => []);

    const uncalibrated = rows.filter(
      (r) =>
        r.value &&
        !r.value.calibratedAt &&
        typeof r.value.bodyExcerpt === 'string' &&
        r.value.bodyExcerpt.trim().length >= 10 &&
        (r.value.normalizedSubject || normalizeDraftSubject(r.value.subject)).length >= 4,
    );
    if (!uncalibrated.length) return empty;

    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const CLOCK_SKEW_MS = 5 * 60_000;
    const consumedKeys = new Set<string>();
    const matchedSubjects = new Set<string>();
    let matched = 0;
    let signalsApplied = 0;

    for (const mail of input.sentMails) {
      const sentText = String(mail.body || mail.snippet || '').trim();
      if (sentText.length < 20) continue;
      const mailSubj = normalizeDraftSubject(mail.subject);
      if (mailSubj.length < 4) continue;
      const mailMs = mail.date ? new Date(mail.date).getTime() : NaN;

      // Match newest uncalibrated baseline with identical normalized subject created before the send.
      let candidate: (typeof uncalibrated)[number] | null = null;
      for (let i = uncalibrated.length - 1; i >= 0; i--) {
        const row = uncalibrated[i];
        if (consumedKeys.has(row.key)) continue;
        const rowSubj = row.value.normalizedSubject || normalizeDraftSubject(row.value.subject);
        if (rowSubj !== mailSubj) continue;
        const createdMs = Date.parse(row.value.createdAt);
        if (Number.isFinite(mailMs) && Number.isFinite(createdMs) && mailMs < createdMs - CLOCK_SKEW_MS) {
          continue;
        }
        candidate = row;
        break;
      }
      if (!candidate) continue;

      consumedKeys.add(candidate.key);
      matchedSubjects.add(mailSubj);
      matched += 1;

      const applied = await recordDraftEditStyle(input.userId, candidate.value.bodyExcerpt, sentText);
      signalsApplied += applied.length;

      await storePut(
        namespace,
        candidate.key,
        { ...candidate.value, calibratedAt: nowIso } as unknown as Record<string, unknown>,
        { ttlMs: DRAFT_BASELINE_LIMITS.ttlMs },
      ).catch(() => undefined);
    }

    return { matched, signalsApplied, matchedSubjects };
  } catch {
    return empty;
  }
}
