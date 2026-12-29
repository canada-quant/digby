/**
 * The name the home-screen greeting uses — "Good morning, <name>" —
 * ticket 89fa8bb3 (owner-approved dispatch 3f3a1046).
 *
 * Resolution order: the display-name preference (Account → Profile, "what
 * Digby calls you"; also settable by the agent via set_preferences)
 * OVERRIDES the signup first name — that is the point: a stale, wrong or
 * signup-inferred name (the deadname case) is corrected without touching
 * the auth/legal account fields. '' / null / undefined on either field
 * falls through; neither set → '' (the greeting renders bare, exactly as
 * before the feature). Trimmed either way.
 *
 * Extracted from app/digby/page.tsx so the resolution order is testable
 * (home-greeting-name.89fa8bb3.test.ts) without mounting the 6k-line page.
 */
export function greetingName(
  user: { displayName?: string | null; firstName?: string | null } | null | undefined,
): string {
  // Trim first: a whitespace-only display name is BLANK, i.e. unset — it
  // falls through to the first name rather than blanking the greeting
  // (no write path can store one — UI, REST and tool all trim — but a
  // blank stored value must never beat a real first name).
  const displayName = String(user?.displayName ?? '').trim();
  if (displayName) return displayName;
  return String(user?.firstName ?? '').trim();
}
