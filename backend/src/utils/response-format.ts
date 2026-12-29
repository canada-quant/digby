/**
 * Schema-constrained output — the REJECTION classifier (schema-constrained output,
 * "owner gap audit #11", ported 2026-11-20).
 *
 * utilityChat can send `response_format: { type: 'json_schema', … }` (the
 * OpenAI structured-output shape vLLM and modern OpenAI-compatible servers
 * enforce). A server WITHOUT structured output answers 400 (or 422) naming the
 * field; the caller then retries that leg once WITHOUT it and latches it off.
 *
 * PRODUCTION BROADENING of the public matcher (deliberate): the public rule
 * required one of unrecognized / unknown / unexpected / not supported /
 * extra inputs / invalid, and only on HTTP 400. DeepSeek — production's
 * primary utility leg — documents only `text` / `json_object`, and its
 * rejection reads like "This response_format type is unavailable now"
 * ('unavailable' — not in the public list) or a serde "unknown variant …
 * expected `text` or `json_object`" body that some servers return as 422. A
 * miss is not harmless: an un-latched rejection fails the WHOLE DeepSeek leg on
 * every memory-extraction call and pushes it onto the fallback. So the rule
 * here is: the body names `response_format` / `json_schema` AND carries a
 * rejection word (the public list + unsupported / unavailable / not available /
 * deserialize / expected); never the opposite complaint ("… is required").
 *
 * It is also read by coding/helper-completion's thinking-off latch so a
 * response_format 400 on a custom endpoint is never mistaken for a rejection
 * of the thinking-off directive (which would disable that directive for the
 * process).
 *
 * LEAF: no imports (besides the shared content-safety guard, itself a leaf).
 */

import { isContentSafetyVerdict } from './content-safety-verdict';

const FIELD_RE = /response[_ -]?format|json[_ -]?schema/i;
const REJECTION_RE = /(?:unrecognized|unknown|unexpected|unsupported|unavailable|not (?:supported|permitted|allowed|available)|extra (?:inputs?|fields?|parameters?)|invalid|deserializ|expected)/i;
/** "response_format is required / missing" — the OPPOSITE complaint (the server WANTS the field). */
const OPPOSITE_RE = /(?:response[_ -]?format|json[_ -]?schema)['"`]?\s*(?:field\s+|parameter\s+)?(?:is|are)\s+(?:required|missing)/i;
/** Words that still make it a rejection of what we SENT even beside an "is required" phrase. */
const STRONG_REJECTION_RE = /(?:unrecognized|unknown|unexpected|unsupported|unavailable|not (?:supported|permitted|allowed|available)|extra (?:inputs?|fields?|parameters?)|deserializ|invalid schema)/i;

/** A provider error body that REJECTS the response_format / json_schema field. Pure; never throws. */
export function isResponseFormatRejection(detail: unknown): boolean {
  const d = String(detail ?? '');
  if (!d || !FIELD_RE.test(d)) return false;
  if (!REJECTION_RE.test(d)) return false;
  if (OPPOSITE_RE.test(d) && !STRONG_REJECTION_RE.test(d)) return false;
  return true;
}

/** The provider's own message from an axios-shaped rejection, bounded. Never throws. */
export function responseFormatErrorDetail(err: unknown, cap = 600): string {
  try {
    const e = err as { response?: { data?: unknown }; message?: unknown } | null;
    const body = e?.response?.data as Record<string, any> | string | undefined;
    const msg = typeof body === 'string'
      ? body
      : (body?.error?.message ?? body?.message ?? body?.detail ?? (body ? JSON.stringify(body) : ''));
    return String(msg || e?.message || '').slice(0, cap);
  } catch {
    return '';
  }
}

/** The error body as text: a parsed body stringified, a text body as is. Never throws. */
function rawErrorBodyText(err: unknown): string {
  try {
    const body = (err as { response?: { data?: unknown } } | null)?.response?.data;
    if (typeof body === 'string') return body;
    return body ? JSON.stringify(body) : '';
  } catch {
    return '';
  }
}

/**
 * An HTTP 400 / 422 whose body rejects response_format / json_schema. Never throws.
 *
 * A CONTENT-SAFETY verdict is never a response_format verdict (ticket
 * 539a23a4): an endpoint that refused the request's content can word its 400
 * like a parameter complaint, and every caller of this predicate then retried
 * WITHOUT the schema and latched the schema off for the leg. The verdict is
 * read from the error's own message positions with the shared guard.
 */
export function isResponseFormatRejectionError(err: unknown): boolean {
  const status = (err as { response?: { status?: unknown } } | null)?.response?.status;
  if (status !== 400 && status !== 422) return false;
  if (isContentSafetyVerdict(responseFormatErrorDetail(err), rawErrorBodyText(err))) return false;
  return isResponseFormatRejection(responseFormatErrorDetail(err));
}
