/**
 * Client for Digby.app's owner-only local EventKit Calendar Unix socket bridge
 * (~/Library/Application Support/Digby/calendar.sock, chmod 0600, getpeereid).
 *
 * Why this exists:
 *   - DigbyAgent / DigbyHelper is a bare Node.js binary with no Info.plist;
 *     macOS Privacy & Security → Calendars has no "+" button, and AppleScript-ObjC
 *     cannot bridge ObjC completion blocks (-1723).
 *   - Digby.app (v0.2.4+) is a signed, notarized .app bundle with
 *     NSCalendarsFullAccessUsageDescription in Contents/Info.plist and native
 *     EventKit support. When Digby.app is running, the Mac agent can read
 *     upcoming Calendar events and request Full Access under Digby.app's real
 *     TCC identity — no mysterious "node" binary and no -1723 bridge failure.
 *   - Fails closed / returns null immediately when Digby.app is not running.
 *
 * 6f19803c (0.9.30): "not running" is no longer a dead end. macOS only shows
 * the Calendars consent prompt to a properly-launched, signed .app bundle — a
 * bare command-line binary (the agent, the `swift` REPL, `osascript`) has no
 * bundle identity and no usage description, so its EventKit request is
 * silently decided "no" and no TCC row is ever minted (measured live on
 * mac-host: the 0.9.29 Swift-REPL request "completed" with the tier
 * unchanged at 0). The fix is ensureAppBridgeReady(): when the socket is
 * absent, the agent LAUNCHES Digby.app through Launch Services (`open -g`)
 * and waits (bounded) for the bridge socket to appear — the request and the
 * reads then ride the app's real bundle identity. A Mac without Digby.app
 * installed is classified honestly (app-not-installed) instead of silently
 * attempting a request that can never reach TCC.
 */

import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { createConnection } from 'net';
import { homedir } from 'os';
import { join } from 'path';
import { classifyConsentEpisode, recordConsentEpisode } from './calendar-consent';

export function calendarBridgeSocketPath(): string {
  const override = process.env.DIGBY_CALENDAR_SOCK_PATH;
  if (override && override.trim()) return override.trim();
  return join(homedir(), 'Library', 'Application Support', 'Digby', 'calendar.sock');
}

function sendBridgeRequest(
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    // Allow isolated fake-osascript unit tests to run without hitting a live Digby.app on the dev Mac.
    if (process.env.DYG_FAKE_OSALOG && !process.env.DIGBY_CALENDAR_SOCK_PATH) {
      return resolve(null);
    }
    const sockPath = calendarBridgeSocketPath();
    if (!existsSync(sockPath)) {
      return resolve(null);
    }

    let settled = false;
    const finish = (val: Record<string, unknown> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(val);
    };

    const sock = createConnection(sockPath);
    const timer = setTimeout(() => finish(null), timeoutMs);
    let buf = '';

    sock.on('connect', () => {
      try {
        sock.end(JSON.stringify(payload) + '\n');
      } catch {
        finish(null);
      }
    });

    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(line);
          finish(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null);
        } catch {
          finish(null);
        }
      }
    });

    sock.on('end', () => {
      if (settled) return;
      const line = buf.trim();
      if (!line) return finish(null);
      try {
        const parsed = JSON.parse(line);
        finish(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null);
      } catch {
        finish(null);
      }
    });

    sock.on('error', () => finish(null));
  });
}

/** Non-requesting status query against Digby.app's Calendar bridge. */
export async function queryAppCalendarStatus(): Promise<{
  granted: boolean;
  tier: number;
  client: string;
  /** 79eb19de: the app bundle version that answered (absent when the
   *  installed Digby.app predates 0.2.5 and does not report one). */
  appVersion?: string;
} | null> {
  const res = await sendBridgeRequest({ action: 'status' }, 2500);
  if (!res || res.ok !== true) return null;
  const tier = typeof res.tier === 'number' ? res.tier : -1;
  const granted = res.granted === true || tier === 3 || tier === 5;
  const client = typeof res.client === 'string' && res.client ? res.client : '/Applications/Digby.app';
  const appVersion = typeof res.appVersion === 'string' && res.appVersion ? res.appVersion : undefined;
  return { granted, tier, client, ...(appVersion ? { appVersion } : {}) };
}

export interface BridgeListResponse {
  ok: boolean;
  events?: unknown[];
  reason?: string;
  tier?: number;
  client?: string;
}

/** Read upcoming events from Digby.app's native EventKit bridge (non-requesting). */
export async function listEventsViaAppBridge(days: number): Promise<BridgeListResponse | null> {
  const res = await sendBridgeRequest({ action: 'list', days }, 8000);
  if (!res) return null;
  return {
    ok: res.ok === true,
    events: Array.isArray(res.events) ? res.events : undefined,
    reason: typeof res.reason === 'string' ? res.reason : undefined,
    tier: typeof res.tier === 'number' ? res.tier : undefined,
    client: typeof res.client === 'string' ? res.client : undefined,
  };
}

/** Ask Digby.app to trigger the real native macOS EventKit Calendars dialog. */
export async function requestAccessViaAppBridge(): Promise<{
  granted: boolean;
  tier: number;
  timedOut: boolean;
  client: string;
  /** 79eb19de: true when the app reported a request was ALREADY in flight
   *  (this call issued nothing) — the honest "pending" signal the 0.2.4 app
   *  could not send, which is how its wedged-latch immediate return
   *  masqueraded as an issued request. Absent on apps < 0.2.5. */
  alreadyInFlight?: boolean;
  /** 79eb19de: the app bundle version that answered (absent = pre-0.2.5
   *  app — the backend's cue to say "update Digby.app", never "update the
   *  agent"). */
  appVersion?: string;
  /** EventKit error message reported by Digby.app (0.2.7+) when a consent request fails. */
  error?: string;
} | null> {
  // (see sendBridgeRequest for the transport; the 65 s bound outlasts a
  // human answering the modal prompt)
  const res = await sendBridgeRequest({ action: 'request' }, 65_000);
  if (!res || res.ok !== true) return null;
  const tier = typeof res.tier === 'number' ? res.tier : 0;
  const granted = res.granted === true || tier === 3 || tier === 5;
  const timedOut = res.timedOut === true;
  const client = typeof res.client === 'string' && res.client ? res.client : '/Applications/Digby.app';
  const alreadyInFlight = res.alreadyInFlight === true;
  const appVersion = typeof res.appVersion === 'string' && res.appVersion ? res.appVersion : undefined;
  const error = typeof res.error === 'string' && res.error ? res.error : undefined;
  return {
    granted,
    tier,
    timedOut,
    client,
    ...(alreadyInFlight ? { alreadyInFlight: true } : {}),
    ...(appVersion ? { appVersion } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * When the user clicks "Open Calendars" on the Integrations card, if Digby.app
 * is running and has never asked for Calendars yet (tier 0), trigger its native
 * EventKit prompt fire-and-forget so macOS actually registers Digby in the
 * Calendars pane the user is about to open.
 */
export function nudgeAppCalendarBridgeIfNeeded(): void {
  void (async () => {
    try {
      // 6f19803c: the user just clicked "Open Calendars" — if Digby.app is not
      // running, LAUNCH it first (they are at the Mac, the app is the only
      // client macOS will actually prompt) and only then fire the request.
      let st = await queryAppCalendarStatus();
      if (!st) {
        const ready = await ensureAppBridgeReady();
        if (!ready.ok) return;
        st = await queryAppCalendarStatus();
      }
      if (st && st.tier === 0) {
        const appRes = await requestAccessViaAppBridge();
        if (appRes) {
          const episode = classifyConsentEpisode({
            tierAfter: appRes.tier,
            requestExit: appRes.alreadyInFlight || appRes.timedOut ? 'timeout' : 'ok',
            idiom: 'digby-app-eventkit',
            ...(appRes.appVersion ? { appVersion: appRes.appVersion } : {}),
          });
          recordConsentEpisode(episode);
        }
      }
    } catch {
      // fire-and-forget: never throws out of the pane-open handler
    }
  })();
}

// ── Digby.app discovery + launch (6f19803c, agent 0.9.30) ──────────────────
//
// macOS TCC will only present the Calendars consent prompt to a properly
// launched .app bundle (bundle id + NSCalendarsFullAccessUsageDescription +
// Launch Services context). The agent is a bare binary, so the ONLY path to a
// real prompt — and to a Calendars row the user can grant — is Digby.app.

/** Where Digby.app may live (first REAL bundle wins). DIGBY_APP_PATH overrides
 *  entirely — the test seam (and a non-standard install). */
export function digbyAppSearchPaths(): string[] {
  const override = (process.env.DIGBY_APP_PATH || '').trim();
  if (override) return [override];
  return ['/Applications/Digby.app', join(homedir(), 'Applications', 'Digby.app')];
}

/** A real .app bundle at `p`: a directory carrying Contents/Info.plist — the
 *  artifact Launch Services needs (and a bare directory is not). */
function isAppBundle(p: string): boolean {
  try {
    return existsSync(p) && existsSync(join(p, 'Contents', 'Info.plist'));
  } catch {
    return false;
  }
}

/** The first installed Digby.app, or null when none is. */
export function findDigbyApp(): string | null {
  return digbyAppSearchPaths().find(isAppBundle) || null;
}

/** What ensureAppBridgeReady() observed. */
export interface AppBridgeReadiness {
  ok: boolean;
  /** Why the bridge could not be readied: 'app-not-installed' (no Digby.app —
   *  the honest terminal state for that Mac) | 'app-launch-failed' (Launch
   *  Services errored — e.g. no GUI session) | 'app-launch-timeout' (the app
   *  was launched but the socket never appeared). Absent when ok. */
  reason?: 'app-not-installed' | 'app-launch-failed' | 'app-launch-timeout';
  /** The .app path that was found (null when none). */
  appPath: string | null;
  /** True when the bridge socket was already live (no launch happened). */
  wasRunning: boolean;
}

/** How long ensureAppBridgeReady waits for the socket after launching the
 *  app (ms). Bound: the app cold-starts in a few seconds; a Mac that cannot
 *  bring the bridge up in 12 s is not going to in 60. */
const APP_BRIDGE_WAIT_DEFAULT_MS = 12_000;

function appBridgeWaitMs(): number {
  const raw = Number(process.env.DIGBY_APP_LAUNCH_WAIT_MS);
  if (!Number.isFinite(raw)) return APP_BRIDGE_WAIT_DEFAULT_MS;
  return Math.max(0, Math.min(raw, 60_000));
}

/** Re-launch latch: one `open` per interval per process, so a Mac whose app
 *  crashes on launch (or has no GUI session) is not re-opened on every
 *  calendar read. DIGBY_APP_LAUNCH_MIN_INTERVAL_MS=0 disables (tests). */
const APP_LAUNCH_MIN_INTERVAL_DEFAULT_MS = 5 * 60 * 1000;
let lastLaunchAt = 0;

function appLaunchMinIntervalMs(): number {
  const raw = Number(process.env.DIGBY_APP_LAUNCH_MIN_INTERVAL_MS);
  if (!Number.isFinite(raw)) return APP_LAUNCH_MIN_INTERVAL_DEFAULT_MS;
  return Math.max(0, raw);
}

/** Launch Digby.app via Launch Services — `open -g <app>` (background; the
 *  app ACTIVATES itself before issuing the consent request — 79eb19de /
 *  Digby.app 0.2.5 — because the system does NOT reliably surface the
 *  Calendars sheet to a never-activated background app, which is what left
 *  the request pending on the 2026-12-02 probe Macs).
 *  DIGBY_APP_LAUNCH_BIN swaps the launcher (tests; never set in prod). */
function launchDigbyApp(appPath: string): Promise<boolean> {
  const bin = (process.env.DIGBY_APP_LAUNCH_BIN || '').trim() || 'open';
  return new Promise((resolve) => {
    try {
      execFile(bin, ['-g', appPath], { timeout: 15_000 }, (err) => resolve(!err));
    } catch {
      resolve(false);
    }
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Make sure Digby.app's calendar bridge socket is live — launching the app
 * through Launch Services when it is not running (6f19803c). Resolves:
 *   ok:true            — the socket is up (wasRunning tells whether we
 *                        launched the app for it).
 *   app-not-installed  — no Digby.app on this Mac: the Calendars consent
 *                        prompt is structurally impossible from the agent
 *                        binary; the caller classifies an honest episode.
 *   app-launch-failed / app-launch-timeout — the app is installed but could
 *                        not be brought up (no GUI session, crash, slow
 *                        start); diagnosable, never silently retried faster
 *                        than the launch latch.
 *
 * ISOLATION SEAM (stricter than sendBridgeRequest's, review nit 4): with
 * DYG_FAKE_OSALOG set and no explicit DIGBY_APP_PATH, the environment is a
 * fake-osascript unit test on a dev Mac — answer app-not-installed WITHOUT
 * touching the dev Mac's real Digby.app, even when a test also points
 * DIGBY_CALENDAR_SOCK_PATH at a scratch socket (the seam must never `open`
 * the real app from a unit test).
 */
export function ensureAppBridgeReady(): Promise<AppBridgeReadiness> {
  return (async () => {
    const sockPath = calendarBridgeSocketPath();
    // Probe real bridge liveness, not just existsSync(sockPath): after a crash
    // or unclean reboot a stale calendar.sock can remain on disk and return
    // ECONNREFUSED, which previously prevented launching Digby.app to rebind it.
    if (existsSync(sockPath) && (await queryAppCalendarStatus()) !== null) {
      return { ok: true, appPath: null, wasRunning: true };
    }

    const isolated = Boolean(process.env.DYG_FAKE_OSALOG) && !process.env.DIGBY_APP_PATH;
    if (isolated) return { ok: false, reason: 'app-not-installed', appPath: null, wasRunning: false };

    const appPath = findDigbyApp();
    if (!appPath) return { ok: false, reason: 'app-not-installed', appPath: null, wasRunning: false };

    const now = Date.now();
    let launchedThisCall = false;
    if (now - lastLaunchAt >= appLaunchMinIntervalMs()) {
      lastLaunchAt = now;
      launchedThisCall = true;
      const launched = await launchDigbyApp(appPath);
      if (!launched) return { ok: false, reason: 'app-launch-failed', appPath, wasRunning: false };
    }

    // When the launch latch suppressed the re-launch (a recent attempt is
    // still inside its interval) and the socket is STILL absent/dead, do not pay
    // the full wait again: the suppressed call already waited out its whole
    // window for this same launch. Reads inside the latch interval fail fast
    // instead of stacking a 12 s tax per read (review nit 2).
    if (!launchedThisCall) {
      return { ok: false, reason: 'app-launch-timeout', appPath, wasRunning: false };
    }

    const deadline = Date.now() + appBridgeWaitMs();
    while (Date.now() < deadline) {
      if (existsSync(sockPath) && (await queryAppCalendarStatus()) !== null) {
        return { ok: true, appPath, wasRunning: false };
      }
      await sleep(250);
    }
    return existsSync(sockPath) && (await queryAppCalendarStatus()) !== null
      ? { ok: true, appPath, wasRunning: false }
      : { ok: false, reason: 'app-launch-timeout', appPath, wasRunning: false };
  })();
}
