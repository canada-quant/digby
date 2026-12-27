/**
 * SEC-8 — the reply-language line of the chat system prompt.
 *
 * When the user's UI language is Canadian French, the agent answers in French
 * unless the user writes in another language. ONE short line, appended by
 * chat-context.ts loadChatContextNode just before the shared AI rules. English
 * (the default) and "never chosen" add nothing, so an English user's prompt is
 * byte-identical to before.
 */
import type { UiLocale } from '../ui-locale';

export const FRENCH_REPLY_LINE =
  "The user's interface language is Canadian French (fr-CA): reply in French unless the user writes in another language.";

const FRENCH_DIACRITIC_RE = /[éèêëàâçîïôùûüœæ]/i;
const FRENCH_CONTRACTION_RE = /\b(?:j|l|d|qu|c|n|s|m|t)['’][a-z]/i;

const FRENCH_WORDS = new Set([
  'je', 'tu', 'nous', 'vous', 'les', 'des', 'une', 'dans', 'pour', 'avec', 'sur',
  'est', 'sont', 'pas', 'que', 'qui', 'quoi', 'comment', 'pourquoi', 'bonjour',
  'salut', 'merci', 'oui', 'mon', 'ma', 'mes', 'votre', 'notre', 'ce', 'cette',
  'ces', 'mais', 'aussi', 'peux', 'veux', 'faire', 'avoir', 'tout', 'tous',
  'bien', 'ici', 'chez', 'moi', 'toi', 'lui', 'elle', 'elles', 'ils', 'donc',
  'alors', 'depuis', 'sans', 'sous', 'entre', 'vers', 'traduire',
]);

const ENGLISH_WORDS = new Set([
  'the', 'and', 'you', 'your', 'my', 'me', 'we', 'they', 'them', 'their', 'this', 'that', 'these',
  'those', 'with', 'from', 'for', 'about', 'into', 'what', 'how', 'why', 'where',
  'when', 'who', 'which', 'can', 'could', 'would', 'should', 'will', 'might', 'must', 'does',
  'did', 'have', 'has', 'had', 'help', 'need', 'want', 'give', 'make', 'tell', 'explain',
  'describe', 'analyze', 'attached', 'file', 'files', 'photo', 'picture', 'fix', 'check',
  'show', 'find', 'write', 'create', 'build', 'read', 'review', 'summarize', 'update',
  'change', 'compare', 'look', 'looking', 'see', 'here', 'yes', 'all', 'again',
  'please', 'thanks', 'thank', 'hello', 'translate', 'english', 'between',
  'there', 'are', 'was', 'were', 'been', 'being', 'not', 'but', 'just', 'some',
  'more', 'most', 'less', 'few', 'little', 'best', 'good', 'big', 'small', 'new', 'old',
  'first', 'last', 'next', 'now', 'today', 'tomorrow', 'yesterday', 'really', 'actually',
  'still', 'already', 'never', 'always', 'every', 'other', 'another', 'only', 'also',
  'then', 'than', 'very', 'much', 'many', 'because', 'after', 'before', 'through',
  'out', 'up', 'down', 'off', 'over', 'under', 'its', 'his', 'her', 'our', 'one', 'two', 'three',
  'going', 'getting', 'doing', 'making', 'trying', 'working', 'using', 'think', 'know',
  'feel', 'seem', 'mean', 'work', 'works', 'worked',
  'weight', 'lower', 'plan', 'lose', 'is', 'it', 'to', 'of', 'in', 'on', 'do', 'i',
]);

/**
 * Conservative check: true only when the user's message is clearly written in
 * English (no French accents/contractions/function words, and multiple distinct
 * English words). Short ambiguous messages ("OK", "123") return false so a
 * fr-CA user keeps their French default.
 */
export function looksClearlyEnglish(text: string | null | undefined): boolean {
  if (!text) return false;
  const cleaned = text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\(s\)/gi, '')
    .trim();
  if (!cleaned) return false;
  if (FRENCH_DIACRITIC_RE.test(cleaned) || FRENCH_CONTRACTION_RE.test(cleaned)) return false;

  const words = cleaned.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.length < 2) return false;

  const englishHits = new Set<string>();
  for (const w of words) {
    if (FRENCH_WORDS.has(w)) return false;
    if (ENGLISH_WORDS.has(w)) englishHits.add(w);
  }
  const threshold = words.length <= 6 ? 2 : 3;
  return englishHits.size >= threshold;
}

export function replyLanguageLine(locale: UiLocale | null | undefined, userMessage?: string): string {
  if (locale !== 'fr-CA') return '';
  if (userMessage && looksClearlyEnglish(userMessage)) return '';
  return FRENCH_REPLY_LINE;
}

const NON_FRENCH_LATIN_MARKERS_RE = /[¿¡ñáíóúüß]/i;
const NON_FRENCH_OTHER_WORDS = new Set([
  'hola', 'gracias', 'esto', 'esta', 'para', 'como', 'pero', 'porque', 'donde', 'cuando', 'por',
  'der', 'die', 'das', 'und', 'nicht', 'ist', 'ein', 'eine', 'bitte', 'danke',
]);

/**
 * Conservative check: true when the user's message is clearly written in French
 * (French diacritics/contractions paired with French words, or multiple distinct
 * French function words without dominating English or other-language markers).
 */
export function looksClearlyFrench(text: string | null | undefined): boolean {
  if (!text) return false;
  const cleaned = text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/`[^`]*`/g, ' ')
    .trim();
  if (!cleaned) return false;
  const words = cleaned.toLowerCase().match(/[a-zàâçéèêëîïôùûüœæ]+/gi) ?? [];
  if (words.length < 2) return false;
  let frHits = 0;
  let enHits = 0;
  let otherLangHits = 0;
  for (const w of words) {
    if (NON_FRENCH_OTHER_WORDS.has(w)) otherLangHits += 1;
    else if (FRENCH_WORDS.has(w)) frHits += 1;
    else if (ENGLISH_WORDS.has(w)) enHits += 1;
  }
  if (otherLangHits > 0 && otherLangHits >= frHits) return false;
  // Reject Spanish/German punctuation/characters unless the message has strong French grammar (e.g. a French sentence mentioning "Cancún" or "Zürich").
  if (NON_FRENCH_LATIN_MARKERS_RE.test(cleaned) && frHits < 2) return false;
  const hasAccentOrContraction = FRENCH_DIACRITIC_RE.test(cleaned) || FRENCH_CONTRACTION_RE.test(cleaned);
  if (hasAccentOrContraction && frHits >= 1 && frHits >= enHits) return true;
  return frHits >= 2 && frHits > enHits;
}

/**
 * Resolve the effective reply language for harness-authored strings (e.g.
 * continuation/handoff notices) from UI locale, the user's current message,
 * and optionally the assistant's reply text.
 * Turn language always takes precedence over UI locale or profile memory.
 */
export function resolveTurnReplyLocale(
  uiLocale: UiLocale | null | undefined,
  userMessage?: string | null,
  assistantAnswer?: string | null,
): UiLocale {
  if (userMessage && looksClearlyEnglish(userMessage)) return 'en-CA';
  if (userMessage && looksClearlyFrench(userMessage)) return 'fr-CA';
  if (assistantAnswer && looksClearlyEnglish(assistantAnswer)) return 'en-CA';
  if (assistantAnswer && looksClearlyFrench(assistantAnswer)) return 'fr-CA';
  return uiLocale === 'fr-CA' ? 'fr-CA' : 'en-CA';
}

const EXPLICIT_LANG_SWITCH_RE =
  /\b(?:translate|translation|traduis|traduire|traduction|en\s+fran[çc]ais|in\s+french|in\s+english|en\s+anglais|in\s+spanish|en\s+espagnol|in\s+german|en\s+allemand|in\s+chinese|in\s+japanese|in\s+korean|in\s+arabic|in\s+russian|how\s+do\s+you\s+say|comment\s+dit-on)\b/i;

/**
 * True when the user explicitly requested a translation or another language, so
 * follow-ups in the requested target language should not be stripped.
 */
export function isExplicitLanguageSwitchRequest(text: string | null | undefined): boolean {
  return Boolean(text && EXPLICIT_LANG_SWITCH_RE.test(text));
}

const FRENCH_CHIP_LEAD_RE =
  /^(?:cr[ée]e[rz]?|g[ée]n[èe]re[rz]?|r[ée]dige[rz]?|r[ée]sume[rz]?|v[ée]rifie[rz]?|pr[ée]pare[rz]?|calcule[rz]?|explique[rz]?|propose[rz]?|transforme[rz]?|exporte[rz]?|ajoute[rz]?|planifie[rz]?|envoie[rz]?|aide-moi|dis-moi|donne-moi|montre-moi|fais-moi|peux-tu|pourrais-tu|puis-je|quels?|quelles?)\b/i;

const NON_LATIN_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0900-\u097f]/;

function isPredominantlyNonLatin(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length < 4) return false;
  let nonLatin = 0;
  for (const ch of letters) {
    if (NON_LATIN_SCRIPT_RE.test(ch)) nonLatin += 1;
  }
  return nonLatin / letters.length >= 0.4;
}

function chipLooksFrench(chip: string): boolean {
  if (looksClearlyFrench(chip)) return true;
  const trimmed = chip.trim();
  if (!trimmed) return false;
  if (FRENCH_CHIP_LEAD_RE.test(trimmed)) {
    if (FRENCH_DIACRITIC_RE.test(trimmed) || FRENCH_CONTRACTION_RE.test(trimmed)) return true;
    const words = trimmed.toLowerCase().match(/[a-zàâçéèêëîïôùûüœæ]+/gi) ?? [];
    if (words.some((w) => FRENCH_WORDS.has(w))) return true;
  }
  return false;
}

export interface TurnFollowUpLanguageContext {
  question?: string | null;
  answer?: string | null;
  uiLocale?: UiLocale | null;
}

/**
 * Determine the strict expected follow-up language for a turn ('en' | 'fr' | null).
 * Returns null when the turn is ambiguous or explicitly asks for a translation.
 */
export function expectedFollowUpLanguage(ctx: TurnFollowUpLanguageContext): 'en' | 'fr' | null {
  if (isExplicitLanguageSwitchRequest(ctx.question)) return null;
  const qEn = looksClearlyEnglish(ctx.question);
  const qFr = looksClearlyFrench(ctx.question);
  if (qEn && !qFr) return 'en';
  if (qFr && !qEn) return 'fr';
  const aEn = looksClearlyEnglish(ctx.answer);
  const aFr = looksClearlyFrench(ctx.answer);
  if (aEn && !aFr) return 'en';
  if (aFr && !aEn) return 'fr';
  if (ctx.uiLocale === 'fr-CA') return 'fr';
  return null;
}

/**
 * Post-generation turn-language consistency invariant for follow-up chips.
 * Prevents bilingual/other-language user profile memory from causing French
 * chips to appear on English turns (or English chips on French turns, or
 * non-Latin script flips on pure-Latin turns).
 */
export function followUpMatchesTurnLanguage(chip: string, ctx: TurnFollowUpLanguageContext): boolean {
  const text = String(chip ?? '').trim();
  if (!text) return false;
  if (isExplicitLanguageSwitchRequest(ctx.question)) return true;

  const turnText = `${ctx.question ?? ''} ${ctx.answer ?? ''}`;
  if (!NON_LATIN_SCRIPT_RE.test(turnText) && isPredominantlyNonLatin(text)) {
    return false;
  }

  const expected = expectedFollowUpLanguage(ctx);
  if (expected === 'en') return !chipLooksFrench(text);
  if (expected === 'fr') return !looksClearlyEnglish(text);
  return true;
}

export function filterFollowUpsByTurnLanguage(
  chips: readonly string[],
  ctx: TurnFollowUpLanguageContext,
): string[] {
  if (!Array.isArray(chips) || chips.length === 0) return [];
  return chips.filter((chip) => followUpMatchesTurnLanguage(chip, ctx));
}

export const TURN_LANGUAGE_PRECEDENCE_ENGLISH_LINE =
  "Language rule: the user's current message is in English — answer and write all deliverables/defaults in English, even if their profile or memory mentions another language, unless they explicitly ask for a translation or another language.";

/**
 * Per-turn volatile language guard preventing persisted profile/memory language
 * facts (e.g. `language: French`) from overriding an explicitly English turn.
 */
export function turnLanguagePrecedenceLine(
  userMessage: string | null | undefined,
  opts?: { uiLocale?: UiLocale | null; memoryText?: string | null },
): string {
  if (!userMessage || !looksClearlyEnglish(userMessage)) return '';
  const hasOtherLangContext =
    opts?.uiLocale === 'fr-CA'
    || Boolean(opts?.memoryText && /\b(?:french|français|francais|fr-ca|québec|quebec|spanish|español|german|deutsch|mandarin|chinese|japanese|korean|arabic|portuguese|italian)\b/i.test(opts.memoryText));
  return hasOtherLangContext ? TURN_LANGUAGE_PRECEDENCE_ENGLISH_LINE : '';
}
