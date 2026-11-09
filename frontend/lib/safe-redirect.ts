/**
 * Same-origin redirect validation (ticket e7be64e7 review, D6).
 *
 * `?redirect=` is attacker-supplied: anyone can hand a freshly-authenticated
 * user a link like `/login?redirect=https://evil.example`, and `router.push()`
 * would happily follow it — an open redirect that turns our login page into
 * phishing infrastructure. Only a PATH-ABSOLUTE, single-slash target is
 * same-origin; everything else (`https://…`, `//evil.example`, `javascript:`,
 * an empty/absent value) falls back to the app root.
 *
 * Note `//host` is protocol-relative and therefore ALSO off-origin, which is
 * why the single-slash check cannot simply be `startsWith('/')`.
 */
export function safeRedirectTarget(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string') return fallback;
  if (!raw.startsWith('/')) return fallback;
  if (raw.startsWith('//')) return fallback;
  // A control character or backslash can be normalised by the browser into an
  // authority component (`/\evil.example`), so refuse those outright.
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;
  return raw;
}