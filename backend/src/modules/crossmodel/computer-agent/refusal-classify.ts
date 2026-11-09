/**
 * Ticket f2bcfdd4 — is a formatted `computer_task` result a REFUSAL (nothing was
 * seen or touched) or an OBSERVATION of the live screen?
 *
 * WHY THIS IS A LEAF. The answer decides whether `ToolCache` may serve the result
 * again, so it is a correctness surface, not a formatting detail: calling an
 * OBSERVATION a refusal puts a live screen read back in a cache that outlives
 * runs and re-serves it as the current screen — the exact stale-text defect this
 * ticket exists for. It lives here, import-free, so it can be tested EXECUTABLY
 * against real formatter output instead of by grepping the formatter's source.
 *
 * WHY IT IS NOT JUST `steps: 0`. The loop's own free rounds — `steps--` for a
 * leak retry, a wait, a nudge (computer-loop.ts:1608/:1718/:1738) — can drive a
 * run that DID dispatch input and DID observe the screen down to `steps: 0`.
 * (An independent review of the first cut of this fix found precisely that.)
 *
 * So the discriminator is STRUCTURAL: the formatter emits ` · harness: ` (the
 * loop's own counters) and ` · frames: ` (the frame-provenance line) ONLY from a
 * session that reached the loop. A refusal never carries either — all six
 * `steps: 0` early returns emit a bare header plus a banner.
 */

/** The two hard banners the formatter emits in place of a normal header. */
export const COMPUTER_BUSY_BANNER = '[COMPUTER_TASK — BUSY]';
export const COMPUTER_UNAVAILABLE_BANNER = '[COMPUTER_TASK — UNAVAILABLE]';

/** Prose the executor returns before any formatter header exists. */
export const COMPUTER_NEVER_STARTED_PREFIXES = [
  'No task provided for computer use.',
  'Computer use is only available for signed-in users',
] as const;

/**
 * Segments only a real session emits. Either one proves the screen WAS observed,
 * whatever the step count says. Kept as exported constants so the tests assert
 * the same literals the formatter renders rather than a paraphrase.
 */
export const COMPUTER_OBSERVED_SEGMENTS = [' · harness: ', ' · frames: '] as const;

const RESULT_HEADER_RE = /\[Computer task result — steps: (\d+)/;

/**
 * True when the result says nothing was seen or touched — i.e. it is safe to
 * re-serve from a cache. False for ANY result that observed the screen, even at
 * `steps: 0`.
 */
export function isComputerTaskRefusal(result: unknown): boolean {
  const text = typeof result === 'string' ? result.trimStart() : '';
  if (!text) return false;
  // Proof the screen was observed outranks EVERYTHING — the step count AND the
  // banners (ticket f2bcfdd4, adversarial review finding A1). Ordering matters:
  // with the banner tests first, a result that carried both a banner and the
  // loop's own counters was classified a refusal, i.e. cacheable, i.e. the
  // stale-text defect this whole leaf exists to prevent. The shipped banner
  // paths happen to emit `steps: 0` with no counters, so the combination is not
  // reachable TODAY — but "unreachable by current call sites" is not a property
  // this leaf should depend on, and the safe direction is unambiguous: when in
  // doubt, call it an observation (cost: one extra device probe) rather than a
  // refusal (cost: a fabricated current screen).
  if (COMPUTER_OBSERVED_SEGMENTS.some((seg) => text.includes(seg))) return false;
  // The two hard banners are refusals regardless of any header.
  if (text.startsWith(COMPUTER_BUSY_BANNER)) return true;
  if (text.startsWith(COMPUTER_UNAVAILABLE_BANNER)) return true;
  const header = RESULT_HEADER_RE.exec(text);
  if (!header) {
    // Never-started shapes the executor emits before any header.
    return COMPUTER_NEVER_STARTED_PREFIXES.some((p) => text.startsWith(p));
  }
  return Number(header[1]) === 0;
}