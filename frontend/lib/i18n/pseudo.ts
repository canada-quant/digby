/**
 * SEC-8 i18n — the en-XA pseudo-locale (development and tests only).
 *
 * Every catalog string becomes accented, ~35% longer and bracketed:
 *   "New chat" → "⟦Ñéŵ çĥåţ ·····⟧"
 * so (1) any English left on a screen is visibly NOT from a catalog, (2) the
 * layout is stressed for longer translations (French runs ~30% longer), and
 * (3) clipped text shows a missing bracket. `{placeholders}` are kept intact.
 */
import { isPluralForms, type Message, type PluralForms } from './translate';

const ACCENTS: Record<string, string> = {
  a: 'å', b: 'ƀ', c: 'ç', d: 'ð', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ', i: 'î', j: 'ĵ', k: 'ķ', l: 'ļ', m: 'ɱ',
  n: 'ñ', o: 'ö', p: 'þ', q: 'ǫ', r: 'ŕ', s: 'š', t: 'ţ', u: 'û', v: 'ṽ', w: 'ŵ', x: 'ẋ', y: 'ý', z: 'ž',
  A: 'Å', B: 'Ɓ', C: 'Ç', D: 'Ð', E: 'É', F: 'Ƒ', G: 'Ĝ', H: 'Ĥ', I: 'Î', J: 'Ĵ', K: 'Ķ', L: 'Ļ', M: 'Ṁ',
  N: 'Ñ', O: 'Ö', P: 'Þ', Q: 'Ǫ', R: 'Ŕ', S: 'Š', T: 'Ţ', U: 'Û', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ', Y: 'Ý', Z: 'Ž',
};

export const PSEUDO_OPEN = '⟦';
export const PSEUDO_CLOSE = '⟧';

/** Pseudo-localize one string (placeholders untouched). */
export function pseudoLocalize(text: string): string {
  let letters = 0;
  const accented = text
    .split(/(\{\w+\})/)
    .map((part) => {
      if (/^\{\w+\}$/.test(part)) return part;
      return part.replace(/[A-Za-z]/g, (ch) => {
        letters += 1;
        return ACCENTS[ch] ?? ch;
      });
    })
    .join('');
  const pad = Math.ceil(letters * 0.35);
  return `${PSEUDO_OPEN}${accented}${pad > 0 ? ` ${'·'.repeat(pad)}` : ''}${PSEUDO_CLOSE}`;
}

export function pseudoMessage(message: Message): Message {
  if (!isPluralForms(message)) return pseudoLocalize(message as string);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(message)) if (typeof v === 'string') out[k] = pseudoLocalize(v);
  return out as PluralForms;
}

/** Pseudo-localize a whole namespace map (same keys). */
export function pseudoNamespace<N extends Record<string, Message>>(ns: N): N {
  const out: Record<string, Message> = {};
  for (const [k, v] of Object.entries(ns)) out[k] = pseudoMessage(v);
  return out as N;
}
