/**
 * SEC-8 — the reply-language line of the chat system prompt.
 *
 * When the user's UI language is Canadian French, the agent answers in French
 * unless the user writes in another language. ONE short line, appended by
 * chat-context.ts loadChatContextNode just before the shared AI rules. English
 * (the default) and "never chosen" add nothing, so an English user's prompt is
 * byte-identical to before.
 */
import type { UiLocale } from '../../crossmodel/ui-locale';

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
