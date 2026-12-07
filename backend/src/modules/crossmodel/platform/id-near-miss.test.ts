/**
 * id-near-miss.test.ts — ticket 5aa2d0af (2026-11-13): the call-time
 * miscopied-id tier. The incident: a byte-haul brief carried the full
 * chatFileId `dc21a0b1-a65e-4db0-974c-ff88c11eea48`; the worker's model
 * passed `dc21a0b1-a65e-4db0-974c-0` (25 shared chars, then divergence —
 * NOT a prefix), got a bare not_found, and retried the SAME wrong id
 * verbatim 3× before self-recovering via list_chat_uploads.
 */
import { isNearMissId, uniqueNearMissId, looksLikeEntityId } from './id-near-miss';

const REAL = 'dc21a0b1-a65e-4db0-974c-ff88c11eea48';
const INCIDENT_GIVEN = 'dc21a0b1-a65e-4db0-974c-0'; // the exact 5aa2d0af shape
const OTHER = '74eddf66-aea1-42d2-a87f-2e81140fcba2';

describe('isNearMissId (5aa2d0af truncated-uuid tier)', () => {
  it('matches the incident shape: 25-char shared head, divergent tail, shorter given', () => {
    expect(isNearMissId(INCIDENT_GIVEN, REAL)).toBe(true);
  });
  it('matches a clean truncation (prefix) of the real id', () => {
    expect(isNearMissId(REAL.slice(0, 30), REAL)).toBe(true);
    expect(isNearMissId(REAL.slice(0, 12), REAL)).toBe(true); // ≥8-char head still a uuid octet+partial
  });
  it('matches a short in-tail typo (one substituted char)', () => {
    const typo = REAL.slice(0, REAL.length - 3) + 'xyz';
    expect(isNearMissId(typo, REAL)).toBe(true);
  });
  it('matches a MID-STRING single-char typo (reviewer: the 0.6 ratio gate hid these)', () => {
    const typo = REAL.slice(0, 13) + 'X' + REAL.slice(14);
    expect(isNearMissId(typo, REAL)).toBe(true);
  });
  it('matches an UPPERCASED copy of the id (reviewer: case-insensitive recovery)', () => {
    expect(isNearMissId('DC21A0B1-A65E-4DB0-974C-0', REAL)).toBe(true);
    expect(isNearMissId(REAL.toUpperCase().slice(0, 26), REAL)).toBe(true);
  });
  it('does NOT match a different file\'s uuid (8-char shared head max)', () => {
    expect(isNearMissId(OTHER, REAL)).toBe(false);
  });
  it('does NOT match identical ids, empty, or non-id strings', () => {
    expect(isNearMissId(REAL, REAL)).toBe(false);
    expect(isNearMissId('', REAL)).toBe(false);
    expect(isNearMissId('list the files please', REAL)).toBe(false);
  });
  it('does NOT match a same-length id that differs early (head < 8)', () => {
    expect(isNearMissId('00000000-' + REAL.slice(9), REAL)).toBe(false);
  });
});

describe('looksLikeEntityId', () => {
  it('accepts dashed uuids and long hex prefixes', () => {
    expect(looksLikeEntityId(REAL)).toBe(true);
    expect(looksLikeEntityId('a36dc5dc1234')).toBe(true);
  });
  it('rejects prose, short hex, and whitespace ids', () => {
    expect(looksLikeEntityId('read the file')).toBe(false);
    expect(looksLikeEntityId('abc')).toBe(false);
    expect(looksLikeEntityId('dc21a0b1 a65e')).toBe(false);
  });
});

describe('uniqueNearMissId', () => {
  it('returns the single readable near-miss among candidates', () => {
    expect(uniqueNearMissId(INCIDENT_GIVEN, [OTHER, REAL, 'e515c8f6-0aaa-4d51-8b09-106c12fd51f8'])).toBe(REAL);
  });
  it('returns null when multiple near-misses (ambiguous → never guess)', () => {
    // two ids sharing the given's head: both near-miss → ambiguous
    const twin = REAL.slice(0, 30) + 'aaaa';
    expect(uniqueNearMissId(INCIDENT_GIVEN, [REAL, twin])).toBe(null);
  });
  it('returns null when no candidate near-matches', () => {
    expect(uniqueNearMissId(INCIDENT_GIVEN, [OTHER])).toBe(null);
  });
});

describe('isNearMissId containment (ticket de732cf7 — the cross-segment splice arm)', () => {
  // The sibling incident: a run cited "1c9b497f" — segments 2+3 of the real
  // uuid f54da441-1c9b-497f-994f-a2a68425a90e concatenated ACROSS the hyphen.
  // It shares NO leading run with the real id, so the ≥8 head gate alone left
  // it suggestion-less and the model retried the SAME wrong id (the 5aa2d0af
  // harm shape). The containment arm recovers it — and keeps every guard.
  const SPLICE_REAL = 'f54da441-1c9b-497f-994f-a2a68425a90e';
  it('matches the splice shape: segments 2+3 concatenated across the hyphen share NO prefix yet recover', () => {
    expect(isNearMissId('1c9b497f', SPLICE_REAL)).toBe(true);
  });
  it('matches a one-char-corrupted splice and a second geography (any offset, not just segment boundaries)', () => {
    expect(isNearMissId('1c9b497e', SPLICE_REAL)).toBe(true);
    expect(isNearMissId('497f994f', SPLICE_REAL)).toBe(true);
  });
  it('matches a tail-segment cite (a2a68425a90e) — a slice, never a prefix', () => {
    expect(isNearMissId('a2a68425a90e', SPLICE_REAL)).toBe(true);
  });
  it('matches a HYBRID splice — shares the octet head then splices on without hyphens (head ≥ 8, neither truncation nor ≤6-close)', () => {
    expect(isNearMissId('dc21a0b1a65e4db0', REAL)).toBe(true);
  });
  it('still rejects a different uuid: no leading run AND no contained slice', () => {
    expect(isNearMissId('1c9b497f', OTHER)).toBe(false);
  });
  it('still rejects identical ids and sub-octet givens (the ≥8 floor governs the containment arm too)', () => {
    expect(isNearMissId('1c9b497f', '1c9b497f')).toBe(false);
    expect(isNearMissId('1c9b497', SPLICE_REAL)).toBe(false); // 7 chars — below the octet floor
  });
  it('uniqueNearMissId suggests the real id for a splice among readable candidates — and stays null when TWO candidates both contain the slice', () => {
    expect(uniqueNearMissId('1c9b497f', [OTHER, SPLICE_REAL])).toBe(SPLICE_REAL);
    const twin = 'aaaaaaa1-1c9b-497f-994f-000000000001';
    expect(uniqueNearMissId('1c9b497f', [SPLICE_REAL, twin])).toBe(null);
  });
});
