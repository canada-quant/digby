/**
 * PROACTIVE AUTH READ-WARN LATCH (tickets e68d9710 google:mail_sent /
 * 146026d6 google:mail_inbox, 2026-12-24): the proactive mail scan emits
 * `proactive: read failed (google:mail_inbox): gmail list: …` once per pass
 * (3/day — the 8-hourly cron) for a STANDING Google OAuth rejection on ONE
 * connected account: "Insufficient Permission … the Google connection needs
 * re-authorizing: Account → Integrations → Google → reconnect". A standing
 * credential is not an internal fault and does not heal between passes.
 *
 * The row counted as an internal-fault row (untagged warn) and the tickets'
 * acceptanceMetric is `app_error_log_count <= 2/24h` with
 * excludeLogClass:'external' — so the subtractive excludeLogClass gate only
 * drops rows TAGGED as external. This module makes the two changes the metric
 * is written for (following the latched external-warning pattern):
 *
 *  1. EMIT EXTERNAL — an auth-class Google read failure goes out via
 *     `logExternal` (logClass:'external'), so the sweep and the acceptanceMetric
 *     can tell "a dependency's credential is stale" from "Digby is broken".
 *     logExternal is the mandatory OBJECT form: `logger.warn(msg, meta)` passes
 *     meta as a winston splat arg, and a printf token (`%`, from a provider
 *     body) would destroy the tag exactly on the interesting rows
 *     (utils/log-level.ts, family 5ae52ca3). A non-auth failure keeps the bare
 *     one-arg `logger.warn(line)` — unchanged.
 *  2. LATCH IT — one row per (label, account) per 24 h, fleet-wide, ridden on
 *     the shared spawn-claim-store seam (config/redis registers the Redis
 *     store; this module must never import config/redis — the hard-won
 *     spawn-claim-store rule) so a worker rotation does not re-announce the
 *     same standing rejection. The local half is a WINDOW, not a Set: once the
 *     24 h window lapses a stable process re-claims (one row per day, never
 *     permanent silence). The claim is RACED against a 500 ms unref'd timeout —
 *     a store that cannot answer must not stall the scan pass; a hung claim is
 *     a store error (fail-open: this process emits once and remembers locally).
 *
 * KEYED BY label + account. The account is the failing account's label (the
 * mail reader passes the allowedLabels leg's label, or the `--- Label (email)
 * ---` fan-out section headers). A DIFFERENT account failing announces under
 * its own key — one broken account never silences another; a standing failure
 * on one account emits <= 1 row / 24 h. When no account is known (single-account
 * fan-out with no section header) the key falls back to ONE key per label, so
 * the label still latches at <= 1 row / 24 h. A multi-account line claims each
 * failing account's key but STILL emits the line at most ONCE.
 *
 * The MESSAGE TEXT is byte-identical to the pre-fix line — the caller builds
 * `proactive: read failed (${label}): ${detail}` exactly as before, so the
 * sweep's fingerprint and the tickets' acceptanceMetric messagePattern match
 * the same text. The fix bounds the FREQUENCY and tags the class; it never
 * blanks the signal.
 */
import { logExternal } from '../../../../utils/log-level';
import { classifyUpstreamErrorText } from '../../integrations/integration-error';
import { activeSpawnClaimStore } from '../../platform/spawn-claim-store';

const AUTH_READ_WARN_WINDOW_SEC = 24 * 60 * 60;
const AUTH_READ_WARN_WINDOW_MS = AUTH_READ_WARN_WINDOW_SEC * 1000;
const AUTH_READ_WARN_CLAIM_TIMEOUT_MS = 500;
const ACCOUNT_UNKNOWN = 'account-unknown';

/** latch key → epoch ms of this process's last local decision (claimed, lost, timed out or no store). */
const authReadWarnedAt = new Map<string, number>();

/** Test isolation only — forget the per-process half of the latch. */
export function __resetProactiveReadWarnLatchForTests(): void {
  authReadWarnedAt.clear();
}

/**
 * The PLATFORM-SIDE sentence families `integrationErrorText` renders for
 * DIGBY's own failures (kind 'gateway' / 'not_configured' / a connector JSON-RPC
 * error). A gateway line can quote the CONTAINER's own 401
 * (`HTTP 401 — the connector refused Digby's service key`), which the shared
 * AUTH_RE would read as an auth rejection — but integration-error.ts's doctrine
 * is explicit that a container status is never the provider's, and the line
 * itself says "a platform-side outage, not the user's Google connection
 * (reconnecting will not help)". Those rows must stay on the untagged
 * internal-fault path: `excludeLogClass:'external'` is subtractive, so tagging
 * a real Digby-side outage external would hide it from the ticket metric.
 */
const PLATFORM_SIDE_DETAIL_RE =
  /\b(?:service did not answer|refused Digby['’]s service key|platform-side outage|reconnecting will not help|not configured on this Digby instance|an admin must set it up|MCP error:)/i;

/**
 * True when a proactive read failure is a Google AUTH-class rejection — the
 * classifier is shared (integration-error.ts AUTH_RE), never a local regex, so
 * the auth/rate_limited/down families keep ONE definition across the product.
 * Only Google labels qualify (the observed standing failure is the Google OAuth
 * connection; a Microsoft failure keeps today's untagged path).
 * Platform-side sentences are excluded FIRST: a gateway line quoting the
 * connector's own HTTP 401 must never be mistaken for the user's credential
 * state (see PLATFORM_SIDE_DETAIL_RE).
 */
export function isGoogleAuthReadFailure(label: string, detail: string): boolean {
  if (!String(label).startsWith('google:')) return false;
  const d = String(detail ?? '');
  if (PLATFORM_SIDE_DETAIL_RE.test(d)) return false;
  return classifyUpstreamErrorText(d) === 'auth';
}

/**
 * The latch keys for one line: one per (label, account), deduplicated and in
 * order; ONE `${label}:account-unknown` key when no account token is known so
 * the label still latches. Accounts are latch-key tokens only — never logged.
 */
export function proactiveAuthReadLatchKeys(label: string, accounts: readonly string[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const raw of accounts ?? []) {
    const acct = String(raw ?? '').trim();
    if (!acct) continue;
    const key = `${label}:${acct}`;
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  if (keys.length === 0) keys.push(`${label}:${ACCOUNT_UNKNOWN}`);
  return keys;
}

/** A rejection that arrives after `ms` — `cancel()` stops it. The timer is unref'd, so a store that never answers cannot hold the process open. */
function timeoutRejection(ms: number, what: string): { promise: Promise<never>; cancel: () => void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(what)), ms);
    t.unref?.();
  });
  return { promise, cancel: () => { if (t) clearTimeout(t); } };
}

/**
 * A Google auth-class proactive read-failure warn, latched to <= 1 row per
 * (label, account) per 24 h fleet-wide (the per-process window when no shared
 * store is registered). The caller builds the EXACT pre-fix line so the message
 * text stays byte-identical; it is emitted through logExternal (object form,
 * logClass:'external') — never `logger.warn(line, meta)`.
 */
export async function warnProactiveAuthReadOnce(
  label: string,
  accounts: readonly string[],
  line: string,
): Promise<void> {
  const keys = proactiveAuthReadLatchKeys(label, accounts);
  const now = Date.now();
  const unlatched = keys.filter((k) => {
    const last = authReadWarnedAt.get(k);
    return last === undefined || now - last >= AUTH_READ_WARN_WINDOW_MS;
  });
  // Every failing account was already announced inside its 24 h window: stay silent
  // (a standing rejection announcing 3×/day is zero-information noise).
  if (unlatched.length === 0) return;

  let emit = false;
  let failedOpen = false;
  try {
    const store = activeSpawnClaimStore();
    if (store) {
      for (const k of unlatched) {
        const race = timeoutRejection(AUTH_READ_WARN_CLAIM_TIMEOUT_MS, 'proactive auth read-warn claim timed out');
        let won: boolean;
        try {
          won = await Promise.race([
            store.claim(
              `digby:proactive:auth-read-warn:${k}`,
              new Date().toISOString(),
              AUTH_READ_WARN_WINDOW_SEC,
            ),
            race.promise,
          ]);
        } finally { race.cancel(); }
        const at = Date.now();
        if (won) emit = true;
        // A lost claim means another process already announced this account inside
        // the 24 h window; remember locally too so later passes skip the round-trip.
        authReadWarnedAt.set(k, at);
      }
    } else {
      failedOpen = true;
    }
  } catch {
    // fail-open — store error OR hung claim: emit once and let the per-process
    // window below bound this process.
    failedOpen = true;
  }

  if (failedOpen) {
    emit = true;
    const at = Date.now();
    for (const k of unlatched) authReadWarnedAt.set(k, at);
  }
  if (emit) logExternal(line);
}
