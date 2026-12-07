/**
 * OWNER-ANSWER PAYLOAD SHAPE (ticket 60370488, 2026-11-10) — pure leaf, no
 * prisma, no env, no imports.
 *
 * THE MISHAP. Owner card oq_5fd95d1e asked the owner to apply an AWS IAM
 * policy and reply with any console error text. One typed option was
 * literally "Error — paste the console error". The recorded answer was that
 * option LABEL alone (31 chars): no diagnostic text arrived, yet the row read
 * `answered` and the gate resolved. The operational work that depended on the
 * pasted evidence (diagnosing a failed IAM save) was therefore blocked a
 * second owner round-trip later — and, decisively, the filer could not TELL
 * which had happened: "answered with the evidence" and "answered without it"
 * were the same row shape. Absence-by-silence, one field over from the
 * f94e91eb truncation lesson ("absence-by-truncation must never look like
 * real absence"): here an answer that carries NO payload must never look like
 * an answer that carries one.
 *
 * THREE SHAPES, and each is load-bearing:
 *   'text'             — free text (the legacy and most common shape: the
 *                        owner typed an answer; the text IS the payload)
 *   'option_only'      — the owner picked a typed option and supplied no
 *                        words of their own. This is the specimen's shape.
 *   'option_with_text' — the owner picked a typed option AND the answer
 *                        carries their own words alongside it.
 *
 * NULL on the row (never returned by this leaf) means a pre-column row whose
 * shape was never recorded — a consumer must render that as UNKNOWN, never as
 * "no payload". Same discipline as owner-answer-preview's `answerTruncated`
 * always-present rule: the defect class is an ABSENT signal reading as a
 * definite one, so the classifier's answer is always definite and the
 * absence case stays distinguishable at the type level (string | null).
 */

/** The stored values of `owner_questions.answerPayload`. */
export type OwnerAnswerPayload = 'text' | 'option_only' | 'option_with_text';

/**
 * Classify what the owner's answer actually carried.
 *
 * `optionMatched` says the answer resolved to one of the card's typed options
 * (the caller already ran matchAnswerToOption — this leaf never re-matches).
 * `ownerWords` is the owner's own text MINUS the option label/id they clicked:
 * the REST/answer path passes the accompanying note (or a typed draft that
 * differs from the label); an empty/whitespace-only value means the click
 * arrived alone.
 *
 * Pure; exported for tests.
 */
export function classifyAnswerPayload(input: {
  /** True when the submitted answer matched one of the card's typed options. */
  optionMatched: boolean;
  /** The owner's own accompanying words (may be '' — a bare option click). */
  ownerWords?: string | null;
}): OwnerAnswerPayload {
  if (!input.optionMatched) return 'text';
  return String(input.ownerWords ?? '').trim() ? 'option_with_text' : 'option_only';
}

/**
 * The machine-readable fields that ride BESIDE an answer in the listing /
 * answer envelope. ALWAYS emits `answerPayload` (a definite value, or null for
 * a pre-column row) plus the boolean a caller branches on — `answerWithoutPa
 * yload` is present ONLY when the shape IS 'option_only', so `undefined` reads
 * as "not that shape" and never as "unknown".
 */
export function ownerAnswerPayloadFields(raw: unknown): {
  answerPayload: OwnerAnswerPayload | null;
  answerWithoutPayload?: true;
} {
  const v = parseStoredAnswerPayload(raw);
  return { answerPayload: v, ...(v === 'option_only' ? { answerWithoutPayload: true as const } : {}) };
}

/** Tolerant read of the stored column: only the three known values survive. */
export function parseStoredAnswerPayload(raw: unknown): OwnerAnswerPayload | null {
  const v = String(raw ?? '').trim();
  return v === 'text' || v === 'option_only' || v === 'option_with_text' ? v : null;
}

/**
 * The one-line owner- and floor-facing label for an answer's payload shape.
 * `null` (pre-column) renders NOTHING — never "without payload", which would
 * be a fabricated claim about a row whose shape was never recorded.
 */
export function describeAnswerPayload(raw: unknown): string | null {
  switch (parseStoredAnswerPayload(raw)) {
    case 'option_only':
      return 'answered WITHOUT a payload — an option was picked and no text came with it';
    case 'option_with_text':
      return 'answered WITH the owner\'s own text alongside the picked option';
    case 'text':
      return 'answered with free text';
    default:
      return null;
  }
}