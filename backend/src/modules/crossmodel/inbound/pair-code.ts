/**
 * AGT-2 — the pairing code itself: format, generation and the `pair <code>`
 * command parser. Pure (node:crypto only) so the channel parsers can import it
 * without pulling Redis or Prisma into their graphs.
 */

import { randomInt } from 'crypto';

export const PAIR_CODE_LENGTH = 8;
const PAIR_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L

/** `pair ABCD2345` / `/pair abcd-2345` / `pair: ABCD 2345` → the normalised code, else null. */
export function parsePairCommand(text: string): string | null {
  const t = String(text ?? '').trim();
  const m = t.match(/^\/?pair\b[:\s]*([A-Za-z0-9][A-Za-z0-9 -]{5,14})\s*$/i);
  if (!m) return null;
  const code = m[1].replace(/[\s-]/g, '').toUpperCase();
  if (code.length !== PAIR_CODE_LENGTH) return null;
  if (![...code].every((c) => PAIR_ALPHABET.includes(c))) return null;
  return code;
}

export function generatePairCode(): string {
  let out = '';
  for (let i = 0; i < PAIR_CODE_LENGTH; i++) out += PAIR_ALPHABET[randomInt(PAIR_ALPHABET.length)];
  return out;
}
