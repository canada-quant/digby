/**
 * Telemetry PRIVACY rules (roadmap SEC-6) — every attribute, log body and
 * opt-in content string passes through here before it can reach an exporter.
 *
 *   1. Never exported: Authorization / Cookie / API-key / password / token
 *      fields (dropped by KEY), user e-mails, bearer / basic credentials,
 *      URL-embedded credentials and every credential shape the shared scanner
 *      knows (platform/secret-scan redactInboundSecrets + utils/redact-credentials).
 *   2. Message text never rides an attribute: the call sites only pass ids,
 *      counts, names and outcomes; `content`-like keys are dropped here as the
 *      backstop. Prompt / completion CONTENT goes to Langfuse only, only with
 *      LANGFUSE_CAPTURE_CONTENT=true, and never for a ghost chat or a kid
 *      account (contentExportAllowed) — and is scrubbed by (1) even then.
 *   3. User ids are a salted HMAC (stable per instance, keyed off JWT_SECRET
 *      with a fixed label — the visitor ip-hash pattern) unless the operator
 *      sets OTEL_EXPORT_USER_IDS=true.
 *
 * Fail-CLOSED for content (a throw drops the string) and fail-open for the
 * export path itself (a throw never reaches the caller).
 */
import crypto from 'crypto';
import { redactUrlCredentials } from '../redact-credentials';
import { redactInboundSecrets } from '../../modules/crossmodel/platform/secret-scan';
import type { TracePrivacy } from '../run-telemetry-context';

export type AttrValue = string | number | boolean | Array<string | number | boolean>;
export type Attributes = Record<string, AttrValue | null | undefined>;

/** A key is dropped outright when its LAST dotted segment names a credential or a person. */
const FORBIDDEN_KEY_SEGMENT = /^(authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|password|passwd|pass|secret|client[-_]?secret|api[-_]?key|x[-_]?api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|bearer|token|session[-_]?token|email|e[-_]?mail|phone|prompt|completion|content|message|messages|body|text|query|args|arguments|result|output|input)$/i;
/** Anywhere in the key: these always mean a credential or a person. */
const FORBIDDEN_KEY_ANYWHERE = /(authorization|cookie|password|api[-_]?key|secret|e[-_]?mail)/i;

/** Keys the exporter itself sets that a naive rule would trip on (semantic-convention names). */
const ALLOWED_KEYS = new Set([
  'gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens', 'gen_ai.token.type',
  'digby.gen_ai.cached_tokens', 'digby.loop_metric.kind', 'digby.loop_metric.unit',
]);

export function isForbiddenAttributeKey(key: string): boolean {
  if (ALLOWED_KEYS.has(key)) return false;
  const last = key.split('.').pop() ?? key;
  return FORBIDDEN_KEY_SEGMENT.test(last) || FORBIDDEN_KEY_ANYWHERE.test(key);
}

/**
 * An e-mail address. The local part and domain are BOUNDED (RFC 5321: 64 / 253)
 * so a match attempt scans a fixed width: the unbounded `[…]+@` form restarted
 * at every character of a long run with no '@' and went quadratic (a 20 KB
 * whitespace-free tool result took ~1.8 s; ENG-17's export timed out in CI). An
 * over-long local part is still masked — the match starts 64 chars before '@'.
 */
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Token|ApiKey|Digest)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const AUTH_HEADER_RE = /\b(authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie)\s*[:=]\s*[^\s,;]+(\s+[^\s,;]+)?/gi;
/** A JSON Web Token (an access token in a log line or an error body). */
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
/** Long opaque runs (keys, tokens, session cookies) that no named pattern caught. 48+ keeps a 40-char git sha readable. */
const OPAQUE_RUN_RE = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{48,}\b/g;

export const EMAIL_MASK = '[email]';
export const SECRET_MASK = '[redacted]';

/**
 * Scrub one string: URL credentials, every scanner-known secret shape, auth
 * headers / schemes, e-mails and long opaque tokens. Never throws (a throw
 * returns '' — content is dropped rather than exported unscrubbed).
 */
export function scrubText(input: unknown): string {
  try {
    let s = typeof input === 'string' ? input : String(input ?? '');
    if (!s) return s;
    s = redactUrlCredentials(s);
    s = redactInboundSecrets(s);
    s = s.replace(AUTH_HEADER_RE, (_m, name: string) => `${name}: ${SECRET_MASK}`);
    s = s.replace(AUTH_SCHEME_RE, (_m, scheme: string) => `${scheme} ${SECRET_MASK}`);
    s = s.replace(JWT_RE, SECRET_MASK);
    s = s.replace(EMAIL_RE, EMAIL_MASK);
    s = s.replace(OPAQUE_RUN_RE, SECRET_MASK);
    return s;
  } catch {
    return '';
  }
}

/**
 * The CREDENTIAL half of scrubText — every pass except the e-mail mask, in the
 * same order (URL credentials, scanner-known secret shapes, auth headers /
 * schemes, JWTs, long opaque runs). For a consumer that treats e-mail
 * addresses as an opt-in PII redaction of its own (ENG-17 training
 * trajectories); scrubText itself is unchanged. Never throws (a throw returns '').
 */
export function scrubSecretsText(input: unknown): string {
  try {
    let s = typeof input === 'string' ? input : String(input ?? '');
    if (!s) return s;
    s = redactUrlCredentials(s);
    s = redactInboundSecrets(s);
    s = s.replace(AUTH_HEADER_RE, (_m, name: string) => `${name}: ${SECRET_MASK}`);
    s = s.replace(AUTH_SCHEME_RE, (_m, scheme: string) => `${scheme} ${SECRET_MASK}`);
    s = s.replace(JWT_RE, SECRET_MASK);
    s = s.replace(OPAQUE_RUN_RE, SECRET_MASK);
    return s;
  } catch {
    return '';
  }
}

/** The e-mail shape scrubText masks (shared so an opt-in PII pass matches the telemetry rule exactly). */
export const EMAIL_PATTERN: RegExp = EMAIL_RE;

const MAX_ATTR_STRING = 256;

/**
 * Attributes safe to export: forbidden keys dropped, null / undefined /
 * non-finite numbers dropped, strings scrubbed and capped, arrays scrubbed per
 * element. Never throws (a throw returns {}).
 */
export function scrubAttributes(attrs: Attributes | undefined | null): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {};
  if (!attrs) return out;
  try {
    for (const [key, v] of Object.entries(attrs)) {
      if (!key || isForbiddenAttributeKey(key)) continue;
      if (v === null || v === undefined) continue;
      if (typeof v === 'number') { if (Number.isFinite(v)) out[key] = v; continue; }
      if (typeof v === 'boolean') { out[key] = v; continue; }
      if (typeof v === 'string') { out[key] = scrubText(v).slice(0, MAX_ATTR_STRING); continue; }
      if (Array.isArray(v)) {
        out[key] = v.slice(0, 32).map((x) => (typeof x === 'string' ? scrubText(x).slice(0, MAX_ATTR_STRING) : x))
          .filter((x) => typeof x !== 'number' || Number.isFinite(x));
      }
    }
  } catch {
    return {};
  }
  return out;
}

// ── User id hashing ───────────────────────────────────────────────────────────

/** The fixed derivation label — changing it re-keys every exported user hash. */
export const USER_HASH_LABEL = 'digby-otel-user-id-v1';
let hashMemo: { jwt: string; key: Buffer } | null = null;

function userHashKey(env: Record<string, string | undefined>): Buffer {
  const jwt = String(env.JWT_SECRET ?? '');
  if (hashMemo && hashMemo.jwt === jwt) return hashMemo.key;
  const key = crypto.createHmac('sha256', jwt || 'digby-no-jwt-secret').update(USER_HASH_LABEL).digest();
  hashMemo = { jwt, key };
  return key;
}

/**
 * The exported form of a user id: `u_` + 24 hex chars of HMAC-SHA256 keyed off
 * the instance's JWT_SECRET (stable across deploys and boxes, not reversible
 * without the secret), or the raw id when `exportRaw` (OTEL_EXPORT_USER_IDS=true).
 * Null for no user.
 */
export function exportUserId(userId: string | null | undefined, exportRaw: boolean, env: Record<string, string | undefined> = process.env): string | null {
  if (typeof userId !== 'string' || !userId) return null;
  if (exportRaw) return userId;
  return `u_${crypto.createHmac('sha256', userHashKey(env)).update(userId).digest('hex').slice(0, 24)}`;
}

// ── Content gate ──────────────────────────────────────────────────────────────

/** May prompt / completion CONTENT be exported for work with these privacy facts? Only opt-in, never ghost, never kid, never after synced work files were read (AGT-8). */
export function contentExportAllowed(captureContent: boolean, privacy: TracePrivacy): boolean {
  return captureContent === true && privacy.ghost !== true && privacy.kid !== true && privacy.workContent !== true;
}

const MAX_CONTENT_CHARS = 32_000;
const MAX_CONTENT_MESSAGES = 20;

/** Bounded, scrubbed text for a Langfuse input / output field. */
export function boundedContent(text: unknown): string {
  const s = scrubText(typeof text === 'string' ? text : '');
  return s.length > MAX_CONTENT_CHARS ? `${s.slice(0, MAX_CONTENT_CHARS)}… [truncated ${s.length - MAX_CONTENT_CHARS} chars]` : s;
}

/**
 * A chat transcript reduced to what Langfuse shows: the LAST N messages,
 * role + scrubbed text only (image parts and tool payload structure become
 * placeholders), bounded in total size. Never throws (a throw returns []).
 */
export function boundedMessages(messages: unknown): Array<{ role: string; content: string }> {
  try {
    if (!Array.isArray(messages)) return [];
    const tail = messages.slice(-MAX_CONTENT_MESSAGES);
    let budget = MAX_CONTENT_CHARS;
    const out: Array<{ role: string; content: string }> = [];
    for (const m of tail) {
      if (budget <= 0) break;
      const role = typeof m?.role === 'string' ? m.role : 'unknown';
      let text = '';
      if (typeof m?.content === 'string') text = m.content;
      else if (Array.isArray(m?.content)) {
        text = m.content.map((p: any) => (p?.type === 'text' && typeof p.text === 'string' ? p.text : `[${String(p?.type ?? 'part')}]`)).join('\n');
      } else if (Array.isArray(m?.tool_calls)) {
        text = m.tool_calls.map((tc: any) => `[tool call: ${String(tc?.function?.name ?? 'tool')}]`).join('\n');
      }
      const clean = scrubText(text);
      const cut = clean.length > budget ? `${clean.slice(0, budget)}… [truncated]` : clean;
      budget -= cut.length;
      out.push({ role, content: cut });
    }
    return out;
  } catch {
    return [];
  }
}
