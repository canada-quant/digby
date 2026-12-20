/**
 * Target-unreachable navigation verdicts — ticket 2c0fbdcb (log-signal family
 * lane beaf4806, 2026-11-28).
 *
 * The incident: LocalBrowserDriver's dispatch catch logged a plain warn for
 * every failed browser action, so a Playwright verdict that the navigation
 * TARGET is unreachable ("page.goto: net::ERR_ADDRESS_UNREACHABLE at
 * http://192.168.1.126:8097/api/health") filed as a weekly framework defect
 * while the target was simply down (12 rows / 4 distinct hours, 2026-11-27
 * 02:11-14:08Z, bounded retry bursts against a LAN host and a tailnet host —
 * the same :8097 service). The browser loop is DESIGNED to survive it: the
 * observation comes back ok:false with the error, the calling agent adapts,
 * no run fails. Same dependency-side class the coding agent tags for vendor
 * verdicts (tickets 996a3e2c / 0ae066fe / 0dc8c577).
 *
 * NARROW BY PREDICATE (the 996a3e2c review-B1 discipline, twice):
 *   - ONLY the net::ERR codes that name the TARGET's own availability
 *     (unreachable / refused / timed-out / no DNS / no internet) and the
 *     page.goto timeout (the target never answered within Playwright's
 *     budget) are "target-unreachable";
 *   - everything else — broker dispatch timeouts, "Unknown method" from an
 *     old agent, agent-offline failures, JS-level errors, aborted
 *     navigations, certificate verdicts — is NOT this class and stays a
 *     plain warn the sweep can file.
 *
 * Import-free leaf so the replay pin (log-signal-family.2c0fbdcb.pin.test.ts)
 * pins the REAL predicate, the same way turn-failure-classification.ts does
 * for the coding agent.
 */

/** Playwright net error codes that are the TARGET's own availability verdict. */
export const TARGET_UNREACHABLE_NET_CODES: ReadonlySet<string> = new Set([
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_INTERNET_DISCONNECTED',
]);

/** `page.goto: net::ERR_<CODE> at <url>` — captures the code (case as Playwright writes it). */
const GOTO_NET_CODE_RE = /page\.goto:\s*net::([A-Z0-9_]+)/;

/** `page.goto: Timeout 30000ms exceeded.` — the target never answered. */
const GOTO_TIMEOUT_RE = /page\.goto:\s*timeout\s+\d+ms\s+exceeded/i;

/** Pure: does this failed-action error message carry a TARGET-side
 *  unreachability verdict (as opposed to a driver/agent/dispatch fault)? */
export function isTargetUnreachableNavigation(message: unknown): boolean {
  const text = String(message ?? '');
  if (!text) return false;
  const net = GOTO_NET_CODE_RE.exec(text);
  if (net) return TARGET_UNREACHABLE_NET_CODES.has(net[1].toUpperCase());
  return GOTO_TIMEOUT_RE.test(text);
}
