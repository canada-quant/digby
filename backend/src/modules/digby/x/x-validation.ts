/**
 * Pure fail-closed X (Twitter) argument validators (leaf module — zero DB/network imports).
 * Reused by both `x-mcp.ts` and `coding-integrations.ts` so mocked-client tests
 * never lose validation helpers.
 */

const TWEET_ID_RE = /^\d{1,22}$/;
const X_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const WOEID_RE = /^\d{1,12}$/;
const ALLOWED_X_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
]);

export function parseXHandle(
  raw: unknown,
  field: string,
  toolName: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a valid X handle (1–15 letters, digits, or underscores).` };
  }
  const cleaned = raw.trim().replace(/^@/, '');
  if (!X_HANDLE_RE.test(cleaned)) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a valid X handle (1–15 letters, digits, or underscores).` };
  }
  return { ok: true, value: cleaned };
}

export function parseXTweetId(
  raw: unknown,
  field: string,
  toolName: string,
  required: true,
): { ok: true; value: string } | { ok: false; error: string };
export function parseXTweetId(
  raw: unknown,
  field: string,
  toolName: string,
  required: false,
): { ok: true; value: string | undefined } | { ok: false; error: string };
export function parseXTweetId(
  raw: unknown,
  field: string,
  toolName: string,
  required: boolean,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    if (!required) return { ok: true, value: undefined };
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a numeric X tweet ID (digits only).` };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a numeric X tweet ID (digits only).` };
  }
  const trimmed = raw.trim();
  if (!TWEET_ID_RE.test(trimmed)) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a numeric X tweet ID (digits only).` };
  }
  return { ok: true, value: trimmed };
}

export function parseXUserTarget(
  raw: unknown,
  field: string,
  toolName: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a numeric X user ID or a valid X handle.` };
  }
  const trimmed = raw.trim();
  if (TWEET_ID_RE.test(trimmed)) return { ok: true, value: trimmed };
  const handle = trimmed.replace(/^@/, '');
  if (X_HANDLE_RE.test(handle)) return { ok: true, value: handle };
  return { ok: false, error: `Tool ${toolName} failed: ${field} must be a numeric X user ID or a valid X handle.` };
}

export function parseXWoeid(
  raw: unknown,
  toolName: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: woeid must be a numeric Yahoo WOEID (digits only, e.g. "1" or "23424977").` };
  }
  const trimmed = raw.trim();
  if (!WOEID_RE.test(trimmed)) {
    return { ok: false, error: `Tool ${toolName} failed: woeid must be a numeric Yahoo WOEID (digits only, e.g. "1" or "23424977").` };
  }
  return { ok: true, value: trimmed };
}

export function parseXText(
  raw: unknown,
  field: string,
  toolName: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: `Tool ${toolName} failed: ${field} must be a non-empty string.` };
  }
  return { ok: true, value: raw };
}

export function parseXTweetTarget(
  raw: unknown,
  toolName = 'x_get_tweet',
): { ok: true; id: string; canonicalUrl: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: `Tool ${toolName} failed: tweet must be an x.com/twitter.com status URL, "user/status/id", or numeric tweet ID.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `Tool ${toolName} failed: tweet must be an x.com/twitter.com status URL, "user/status/id", or numeric tweet ID.` };
  }
  if (TWEET_ID_RE.test(trimmed)) {
    return { ok: true, id: trimmed, canonicalUrl: `https://x.com/i/web/status/${trimmed}` };
  }
  const shorthandWeb = /^i\/web\/status(?:es)?\/(\d{1,22})\/?$/i.exec(trimmed);
  if (shorthandWeb) {
    return { ok: true, id: shorthandWeb[1], canonicalUrl: `https://x.com/i/web/status/${shorthandWeb[1]}` };
  }
  const shorthandUser = /^([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{1,22})\/?$/i.exec(trimmed);
  if (shorthandUser) {
    return { ok: true, id: shorthandUser[2], canonicalUrl: `https://x.com/${shorthandUser[1]}/status/${shorthandUser[2]}` };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: `Tool ${toolName} failed: tweet must be an x.com/twitter.com status URL, "user/status/id", or numeric tweet ID.` };
    }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !ALLOWED_X_HOSTS.has(parsed.hostname.toLowerCase())) {
      return { ok: false, error: `Tool ${toolName} failed: tweet URL host must be x.com or twitter.com.` };
    }
    const webMatch = /^\/i\/web\/status(?:es)?\/(\d{1,22})(?:\/.*)?$/i.exec(parsed.pathname);
    if (webMatch) {
      return { ok: true, id: webMatch[1], canonicalUrl: `https://x.com/i/web/status/${webMatch[1]}` };
    }
    const userMatch = /^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{1,22})(?:\/.*)?$/i.exec(parsed.pathname);
    if (userMatch) {
      return { ok: true, id: userMatch[2], canonicalUrl: `https://x.com/${userMatch[1]}/status/${userMatch[2]}` };
    }
    return { ok: false, error: `Tool ${toolName} failed: tweet URL must point to a valid /<user>/status/<id> post.` };
  }
  return { ok: false, error: `Tool ${toolName} failed: tweet must be an x.com/twitter.com status URL, "user/status/id", or numeric tweet ID.` };
}
