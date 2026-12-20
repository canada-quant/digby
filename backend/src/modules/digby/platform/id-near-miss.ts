/**
 * ID NEAR-MISS (call-time miscopied-id tier — tickets 5aa2d0af / d89b8240,
 * 2026-11-13, + the de732cf7 containment arm 2026-12-01; the call-time
 * extension of the 7ea4819b conviction lineage).
 *
 * The incident (5aa2d0af): a dispatched byte-haul brief carried the FULL
 * chatFileId `dc21a0b1-a65e-4db0-974c-ff88c11eea48`; the worker's model
 * miscopied it as `dc21a0b1-a65e-4db0-974c-0` (25 leading chars identical,
 * then divergence — NOT a prefix), retried the truncated id verbatim 3×
 * against a bare `not_found`, and only self-recovered by re-listing uploads.
 * A bare not_found carries zero recovery signal: the model cannot tell "no
 * such file" from "you mangled the id", so it retries the SAME wrong id.
 *
 * This leaf gives tool executors a cheap, SAFE near-miss check for exactly
 * that shape: the caller's id and a real id share a long leading run (≥ 8
 * chars — a full uuid octet) and are otherwise close (the shorter id is
 * mostly a prefix of the real one, or the edit distance is small relative to
 * length). A UNIQUE near-miss among the candidates the caller may READ
 * becomes a corrective suggestion in the tool's error; no leak ever names an
 * id the caller cannot read (the caller supplies the candidate list —
 * executors must filter to readable rows BEFORE calling in here).
 *
 * Pure, dependency-free: both the platform executors and their jest
 * scaffolds load it with no module graph.
 */

/** Shaped like one of our entity ids (uuid, or an 8-hex citation prefix). */
export function looksLikeEntityId(v: string | null | undefined): boolean {
  const s = String(v ?? '').trim();
  if (!s || /\s/.test(s)) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) || /^[0-9a-f]{8,}/i.test(s);
}

/** Length of the leading run of identical chars. */
function commonPrefixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/** True when `given` is mostly a prefix of `real` (a truncation, not a typo
 *  in the middle): they agree on every compared char over ≥ 80 % of `given`. */
function isTruncationOf(given: string, real: string): boolean {
  if (given.length >= real.length) return false;
  return commonPrefixLen(given, real) >= Math.ceil(given.length * 0.8);
}

/**
 * Is `given` a plausible mis-transcription of `real`? The 5aa2d0af shape
 * (25-char shared head, divergent tail) passes; a different file's uuid
 * (8-char shared head at most — uuids are random per octet) fails.
 * Case-insensitive (a model copying an UPPERCASED id still recovers; stored
 * ids are lowercase so this can only widen recovery, never mismatch).
 */
export function isNearMissId(given: string, real: string): boolean {
  const g = String(given ?? '').trim().toLowerCase();
  const r = String(real ?? '').trim().toLowerCase();
  if (!g || !r || g === r) return false;
  if (!looksLikeEntityId(g) || !looksLikeEntityId(r)) return false;
  const head = commonPrefixLen(g, r);
  // The hard gate: a shared head of ≥ 8 chars (a full uuid octet). Two
  // RANDOM ids sharing 8+ leading chars is ~16⁻⁸ — for anything past this
  // gate the truncation/Levenshtein checks below are decisive on their own.
  if (head >= 8) {
    // Truncation: the given id simply ends early (any tail divergence of ≤ 20 %).
    if (isTruncationOf(g, r)) return true;
    // Otherwise the whole strings must be close: ≤ 6 edits covers a mid-string
    // typo, a dropped/inserted dash, or a short mangled tail. A different
    // entity that passed the 8-char head gate differs in ~2 dozen positions,
    // far over 6 — so this is safe without an additional ratio gate.
    if (levenshteinWithin(g, r, 6) <= 6) return true;
  }
  // (ticket de732cf7, 2026-12-01) CONTAINMENT — the last resort, at ANY head
  // length: a cross-segment splice ("1c9b497f" = segments 2+3 of the real
  // uuid, concatenated across the hyphen) shares no usable leading run and
  // is neither a truncation nor ≤6-close, yet is a contiguous run of the
  // DE-HYPHENATED real id — the same prefix-only blindness the conviction
  // tier's window had. Covers the headless splice AND the hybrid (a given
  // that shares the octet head then splices on without the hyphens: head
  // ≥ 8 yet neither truncation nor ≤6-close). Without this arm a spliced
  // id passed to a tool executor gets a bare not_found and the model
  // retries the SAME wrong id (the 5aa2d0af harm shape).
  return isContainedSlice(g, r);
}

/**
 * (ticket de732cf7) True when the de-hyphenated given id is a contiguous
 * slice of the de-hyphenated real id, or within one corrupted char of one —
 * the cross-segment splice the leading-run gate cannot see. The given must
 * be ≥ 8 chars (the same uuid-octet floor as the head gate) and STRICTLY
 * shorter than the real id (it is a slice, not a peer); the ≤1 budget is
 * the corruption allowance the conviction tier (stampMiscopiedIds,
 * MISCOPY_PREFIX_MAX) allows a short cited id. A random id passing this by
 * accident is the same birthday-collision class the head gate polices, and
 * uniqueNearMissId's single-hit requirement still refuses ambiguous
 * suggestions.
 */
function isContainedSlice(g: string, r: string): boolean {
  const sg = g.replace(/-/g, '');
  const sr = r.replace(/-/g, '');
  if (sg.length < 8 || sr.length <= sg.length) return false;
  for (let i = 0; i + sg.length <= sr.length; i++) {
    if (levenshteinWithin(sg, sr.slice(i, i + sg.length), 1) <= 1) return true;
  }
  return false;
}

/** Levenshtein distance, early-exited at `max + 1` (banded, O(len·max)). */
export function levenshteinWithin(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  if (a === b) return 0;
  // single-row DP over b, keeping only a window of `max + 1` diagonals is the
  // classic band, but these ids are ≤ 64 chars — the plain full row is fine
  // and easier to verify.
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * The unique near-miss for `given` among `candidates` (already
 * access-filtered by the caller), or null. Multiple near-misses stay null —
 * an ambiguous suggestion is worse than none (the model would guess).
 */
export function uniqueNearMissId(given: string, candidates: readonly string[]): string | null {
  const hits = candidates.filter((c) => isNearMissId(given, c));
  return hits.length === 1 ? hits[0] : null;
}
