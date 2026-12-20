/**
 * Platform System Mailbox Identity Helper.
 *
 * Identifies email addresses belonging to this Digby instance's own outbound /
 * inbound platform mail identity (`DIGBY_SMTP_USER`, `DIGBY_SMTP_FROM`,
 * `DIGBY_IMAP_USER`).
 *
 * Security / privacy boundary:
 *   The platform's shared system mailbox carries transactional mail for all
 *   users on the instance (password resets, reminders, digests, inbound email
 *   channel threads). It must never be scanned by proactive passes or indexed
 *   into any user's memory, even if an operator/test user shares that address
 *   or connects it via Google Workspace / Microsoft 365 OAuth.
 *
 * Pure, dependency-free leaf (safe to import from keyless unit tests).
 */

const EMAIL_ADDR_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Extract normalized lowercase email address(es) from a bare or RFC 5322 header value. */
export function extractEmailAddresses(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const matches = raw.match(EMAIL_ADDR_RE);
  if (!matches || matches.length === 0) return [];
  return [...new Set(matches.map((m) => m.trim().toLowerCase()))];
}

/**
 * Return the set of lowercase email addresses configured as this instance's
 * platform system mailbox (SMTP sender / reply-to / IMAP inbound mailbox).
 * Derived strictly from env vars — never hardcoded to a single deployment.
 */
export function platformSystemMailboxAddresses(
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const out = new Set<string>();
  const rawValues = [
    env.DIGBY_SMTP_USER,
    env.DIGBY_SMTP_FROM,
    env.DIGBY_IMAP_USER,
  ];
  for (const val of rawValues) {
    for (const addr of extractEmailAddresses(val)) {
      out.add(addr);
    }
  }
  return out;
}

/**
 * True if `candidate` (bare email or RFC 5322 header like `"Digby <bot@example.com>"`)
 * matches any platform system mailbox address configured on this instance.
 */
export function isPlatformSystemMailbox(
  candidate: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  const systemAddresses = platformSystemMailboxAddresses(env);
  if (systemAddresses.size === 0) return false;
  for (const addr of extractEmailAddresses(candidate)) {
    if (systemAddresses.has(addr)) return true;
  }
  return false;
}
