/**
 * Tier-0 Calendar CONSENT REQUEST — the agent's ONE requesting EventKit
 * call (ticket daf8706a, agent 0.9.11; REPAIRED 2026-11-06; REWORKED
 * 6f19803c, agent 0.9.30).
 *
 * THE DEADLOCK (mac-host, 2026-10-27): EKEventStore's
 * requestAccessToEntityType is the only thing that makes macOS create a
 * Calendars TCC row for a client, and the agent never called it — so a Mac
 * where the agent had never asked had NO row to grant. The user toggled the
 * "Digby" app ON (a DIFFERENT TCC client than the agent binary) and reads
 * still failed with calendar-denied, forever.
 *
 * THE 0.9.23 REPAIR (kept): request outcomes are OBSERVED and classified
 * (calendar-consent.ts), never assumed — the tier always comes from the
 * plain status API, and an episode is persisted so the backend can report
 * what actually happened.
 *
 * THE 0.9.30 REWORK (6f19803c — measured live 2026-12-01 on four Macs):
 * macOS only presents the Calendars consent prompt to a properly-launched,
 * signed .app bundle (bundle id + NSCalendarsFullAccessUsageDescription in
 * Info.plist + a Launch Services launch context). Privacy & Security →
 * Calendars has NO "+" button, so a bare command-line binary can never be
 * granted by hand either. The 0.9.29 fallbacks were therefore structurally
 * dead and DISHONEST in their success shapes:
 *   - the `swift` REPL script (staged to a tmpdir, run via the swift CLI)
 *     called the real requesting API — but from an ad-hoc CLI client with
 *     no bundle identity and no usage description, so macOS decided
 *     nothing, showed no prompt, minted no row, and the episode read
 *     "issued — no decision" (mac-host's exact confusion);
 *   - the osascript AppleScript-ObjC idiom cannot bridge ObjC completion
 *     blocks at all (-1723) and recorded bridge-failed forever
 *     (mac-host).
 * Both idioms are DELETED. The one requesting path left is Digby.app's
 * native EventKit bridge (calendar-bridge.ts): when the app is not running
 * the agent LAUNCHES it through Launch Services (`open -g`) and waits
 * (bounded) for its calendar.sock — the request then fires under the app's
 * real signed bundle identity, the native dialog appears, and the TCC row
 * the user can grant is minted. A Mac without Digby.app installed records
 * the honest terminal state `app-missing` (remedy: install the app — not a
 * settings toggle, not a retry).
 *
 * THE TRUTH COMES FROM THE STATUS API, NOT FROM THE REQUEST. The reported
 * tier is always what the app bridge OBSERVED after its request. A request
 * that "succeeded" while the tier stayed 0 is recorded as `dispatched`
 * (asked, no decision observed) and NEVER as granted; only tier 3/5 reads
 * granted.
 *
 * INVARIANTS (pinned by test/tier0-request.daf8706a.test.mjs and
 * test/calendar-consent.2026-11-06.test.mjs):
 *   - THE ONLY requesting EventKit path: the app-bridge 'request' action.
 *     calendar.ts, index.ts, permissions.ts, tcc-regrant.ts, api.ts and
 *     config.ts stay free of requestAccessToEntityType / any requesting
 *     API (the c44b19e9 pin on the read + preflight surfaces remains
 *     literally true; the 0.9.8 rule "status surfaces never drive a
 *     requesting API" is untouched — the poll, status probe and preflight
 *     never import this module).
 *   - ONCE per process lifetime, AND once per consent episode: a persisted
 *     episode younger than EPISODE_REPROMPT_SUPPRESS_MS (dialog-open or
 *     dispatched) suppresses a re-fire across a relaunch, so a restart loop
 *     cannot stack prompts.
 *   - FIRE-AND-FORGET from the caller: never throws out of the caller. The
 *     RESULT is classified and persisted (calendar-consent.ts); since
 *     79eb19de the tier-0 read bound-waits the in-flight request (≤8 s,
 *     see pendingCalendarRequest) so the FRESH observation rides the SAME
 *     read's payload — a request still open behind a modal is reported via
 *     the persisted episode, never awaited unbounded.
 */

import {
  classifyConsentEpisode,
  consentLogLine,
  isStaleConsentEpisode,
  readConsentEpisode,
  recordConsentEpisode,
  type CalendarConsentEpisode,
} from './calendar-consent';
import { ensureAppBridgeReady, requestAccessViaAppBridge } from './calendar-bridge';
import { findDigbyApp } from './calendar-bridge';

/** A suppressed re-fire window across process restarts. macOS shows the
 *  consent prompt once per client anyway; this stops a relaunch loop from
 *  spawning a prompt-storm while an episode is genuinely undecided. */
export const EPISODE_REPROMPT_SUPPRESS_MS = 10 * 60 * 1000;

let tier0RequestFired = false;
/** 79eb19de: the in-flight runRequest() promise (null once it settles, and
 *  null when nothing was fired in this process). The read path bounds-waits
 *  on it so the payload it builds carries the FRESH observation whenever the
 *  request settles quickly — never a pre-request episode presented as the
 *  current state. */
let pendingRequest: Promise<void> | null = null;

/** The in-flight consent request, or null (79eb19de). Non-requesting,
 *  never rejects — the read path races it against a short timer. */
export function pendingCalendarRequest(): Promise<void> | null {
  return pendingRequest;
}

/** True when a persisted episode is recent enough that re-firing would stack
 *  prompts across a relaunch. Read-only (non-requesting). A STALE episode
 *  (deleted pre-0.9.30 idiom / old agent — 79eb19de) never suppresses: it is
 *  a relic of machinery this agent no longer runs, not a live open prompt. */
function episodeSuppressesRefire(now: number): boolean {
  const prev = readConsentEpisode();
  if (!prev) return false;
  if (isStaleConsentEpisode(prev)) return false;
  if (prev.state !== 'dialog-open' && prev.state !== 'dispatched') return false;
  const at = Date.parse(prev.at);
  if (!Number.isFinite(at)) return false;
  return now - at < EPISODE_REPROMPT_SUPPRESS_MS;
}

/** The one log line that tells an operator exactly what to do on a Mac whose
 *  app is missing (the state the 0.9.29 code could only report as "no
 *  decision"). */
function appMissingLogHint(episode: CalendarConsentEpisode, reason: string, appPath: string | null): string {
  if (episode.state !== 'app-missing') {
    return ` — the EventKit consent request could not be issued on this Mac (${reason}${appPath ? `, app: ${appPath}` : ''}); macOS will only prompt a signed .app bundle for Calendars`;
  }
  return ' — macOS only prompts a signed .app bundle for Calendars and Digby.app is not installed on this Mac; install it (digby.ai → Download for Mac) and the agent will route its Calendars consent request and reads through it';
}

/** Issue the consent request through Digby.app's signed EventKit identity,
 *  classify + persist what was OBSERVED. Never throws (the caller contract);
 *  every failure path records an honest episode. */
async function runRequest(): Promise<void> {
  // Path 1: the live app bridge (Digby.app running) — the only client macOS
  // will actually prompt.
  let appRes = await requestAccessViaAppBridge();
  if (!appRes) {
    // The socket is absent: Digby.app is not running. LAUNCH it (Launch
    // Services, bounded wait — 6f19803c) so the request rides the app's real
    // bundle identity instead of a bare CLI client macOS silently ignores.
    const ready = await ensureAppBridgeReady();
    if (!ready.ok) {
      const appMissing = ready.reason === 'app-not-installed';
      const episode = classifyConsentEpisode({
        tierAfter: null,
        requestExit: appMissing ? 'app-missing' : 'staging-failed',
        idiom: appMissing ? 'app-bundle' : 'app-launch',
      });
      recordConsentEpisode(episode);
      console.error(consentLogLine(episode) + appMissingLogHint(episode, ready.reason || 'unknown', ready.appPath));
      return;
    }
    appRes = await requestAccessViaAppBridge();
  }
  if (!appRes) {
    // The app was brought up but the bridge never answered — our plumbing,
    // honestly classified as request-failed (NOT dispatched: nothing was
    // issued, and the old code's exact sin was reporting that shape as
    // "asked, no decision").
    const episode = classifyConsentEpisode({ tierAfter: null, requestExit: 'staging-failed', idiom: 'app-bridge' });
    recordConsentEpisode(episode);
    console.error(consentLogLine(episode) + ' — Digby.app was launched but its calendar bridge never answered');
    return;
  }
  const episode = classifyConsentEpisode({
    tierAfter: appRes.tier,
    // 79eb19de: `alreadyInFlight` means THIS call issued nothing — a request
    // is already open on that Mac (usually behind a prompt awaiting an
    // answer). The honest classification is the same as a bounded wait that
    // expired: dialog-open ("a request is open / may be waiting"), never
    // "dispatched" ("we asked, no decision") — which is what the wedged
    // 0.2.4 app's immediate tier-0 return used to be recorded as.
    requestExit: appRes.alreadyInFlight || appRes.timedOut ? 'timeout' : 'ok',
    idiom: 'digby-app-eventkit',
    ...(appRes.appVersion ? { appVersion: appRes.appVersion } : {}),
  });
  recordConsentEpisode(episode);
  console.log(consentLogLine(episode));
}

/**
 * Fire the tier-0 consent request once per process (and once per consent
 * episode), then classify + persist what was OBSERVED. Called ONLY by
 * calendar.ts's tier-0 classification (the read path) — the poll/status/
 * preflight surfaces never import this module, keeping the 0.9.8
 * no-requesting-probe invariant intact.
 *
 * Strategy (v0.9.30, 6f19803c): Digby.app's native EventKit bridge is the
 * ONE requesting path. If the app is not running, the agent launches it via
 * Launch Services and waits (bounded) for its calendar.sock. A Mac without
 * the app installed records the honest terminal state `app-missing`.
 *
 * Fire-and-forget by contract: returns immediately, never throws.
 */
/** Minimum Digby.app version carrying the com.apple.security.personal-information.calendars
 *  Hardened Runtime entitlement — episodes recorded on older app builds (0.2.4–0.2.6)
 *  auto-denied before prompting, so upgrading Digby.app should re-arm consent automatically
 *  without requiring a manual daemon restart. */
const MIN_ENTITLED_APP_VERSION = [0, 2, 7];

function versionBelow(raw: string | undefined, floor: number[]): boolean {
  if (!raw) return false;
  const parts = raw.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < floor.length; i++) {
    const a = parts[i] ?? 0;
    if (a < floor[i]) return true;
    if (a > floor[i]) return false;
  }
  return false;
}

/** Allow the process-lifetime latch to re-arm ONLY when a prior attempt could
 *  not reach an entitled Digby.app (app newly installed, transient launch/bridge
 *  failure after cooldown, or Sparkle-updated from an unentitled ≤0.2.6 app). */
function shouldRearmTier0Request(now: number): boolean {
  const prev = readConsentEpisode();
  if (!prev) return false;
  const at = Date.parse(prev.at);
  const ageMs = Number.isFinite(at) ? now - at : Infinity;
  if (prev.state === 'app-missing' && findDigbyApp() !== null) return true;
  if (prev.state === 'request-failed' && ageMs >= EPISODE_REPROMPT_SUPPRESS_MS) return true;
  if (
    (prev.state === 'dispatched' || prev.state === 'dialog-open') &&
    versionBelow(prev.appVersion, MIN_ENTITLED_APP_VERSION) &&
    ageMs >= EPISODE_REPROMPT_SUPPRESS_MS
  ) {
    return true;
  }
  return false;
}

export function requestCalendarAccessOnce(): void {
  if (tier0RequestFired && !pendingRequest && shouldRearmTier0Request(Date.now())) {
    tier0RequestFired = false;
  }
  if (tier0RequestFired) return;
  tier0RequestFired = true;
  if (episodeSuppressesRefire(Date.now())) {
    // An undecided episode from a few minutes ago — macOS is still holding
    // (or the owner has not answered) the prompt this process asked for.
    // Do not stack a second one; the persisted episode is the report.
    return;
  }
  pendingRequest = runRequest().then(
    () => {
      pendingRequest = null;
    },
    () => {
      // Same contract as every caller above: the requester NEVER throws out of
      // the read path. An unexpected failure still leaves the previous episode
      // (the persisted truth) untouched rather than inventing a state.
      pendingRequest = null;
    },
  );
}
