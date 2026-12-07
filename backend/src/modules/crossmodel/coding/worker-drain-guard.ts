/**
 * Claim-side drain guard (ticket 41b65cc8, 2026-11-28 — the claim-side half
 * of mishap 0ccf227b; the removal-side half is upstream PR).
 *
 * WHAT HAPPENED: deploy wave 46159075966 reported SUCCESS while its old-color
 * removal failed silently (`compose down ... || true` + `docker rm -f ... ||
 * true`). The OLD worker container never received SIGTERM — so worker.ts's
 * drain() contract (2026-09-24: on SIGTERM stop claiming runs+crons, finish
 * in place) never engaged — and it kept WINNING schedule-firing claim races
 * with pre-deploy code for ~47 min until stopped by hand. A drainer that is
 * alive but was never SIGTERM'd is invisible to sha-based deploy-health.
 *
 * THE GUARD: the claim path itself now consults the box's authoritative
 * blue-green state. deploy-blue-green.sh commits the new active color to
 * /opt/crossmodel/.active-color AFTER the did-it-work window proves the new
 * color under real traffic and BEFORE the old stack is drained/removed (the
 * "Commit new color as live" step) — that write is the definitive retirement
 * fact for the old color, and it is delivered on a path (the compose dir,
 * already bind-mounted read-only at /repo for closure-evidence replay tests)
 * that does NOT depend on SIGTERM delivery or on the teardown succeeding.
 *
 * THE RULE (workerRetirementSignal — pure, unit-tested): a worker is retired
 * iff the file names a DIFFERENT color than its own BG_COLOR AND the file's
 * mtime is at/after the worker's own start. The freshness clause is what
 * keeps a freshly deployed worker from parking itself: a file write that
 * PREDATES the process's start is a PREVIOUS deploy's flip (this worker is
 * the incoming color — the same deploy will flip the file TO its color
 * minutes later, after its did-it-work window). Same idiom as the
 * stale-drain-marker repair (ea1fd741) and deploy-coding-worker.sh's
 * marker_predates_start.
 *
 * FAIL-CLOSED (per the ticket): once a worker has READ a valid retirement it
 * LATCHES — the latch is process-lifetime and one-way, so a later flip back
 * to the worker's own color can never resurrect it (blue-green alternates:
 * an old parked drainer seeing "its" color active again must NOT resume
 * claiming — the live worker of that color is a different, newer container).
 * A file that is UNREADABLE or holds a non-color value (a torn `tee` write:
 * the deploy truncates+rewrites the file in place) is UNKNOWN — claims pause
 * for that tick (fail-closed) but nothing latches: the next tick re-reads.
 * A missing file (ENOENT — box C's coding-worker deploys, self-host, local
 * dev, or the first boot before any flip) means no signal: the guard is
 * inert and healthy-box claim behavior is byte-for-byte unchanged.
 *
 * WHAT THE WORKER DOES ON RETIREMENT: zero new claims from both consumers
 * (worker.ts's run tick gates every claimNextRun iteration; the cron loop's
 * shouldClaim gate skips claimDueCronJob), then the existing drain()
 * contract parks it — in-flight runs finish in place, the drain marker is
 * kept so servingBuild()/telemetry label the parked drainer draining:true,
 * and the process STAYS ALIVE (restart: unless-stopped would resurrect an
 * exiting drainer as a fresh live claimer — the container's removal belongs
 * to the deploy's old-color teardown, upstream PR).
 */

import * as fs from 'fs';
import logger from '../../../utils/logger';

/** Where the compose-dir mount puts .active-color inside the container. */
export const WORKER_ACTIVE_COLOR_FILE_DEFAULT = '/repo/.active-color';

/** The colors deploy-blue-green.sh ever writes (case statement, else exit 1). */
const LEGAL_COLORS = new Set(['blue', 'green']);

/** Result of one signal read — see workerRetirementSignal for semantics. */
export type ClaimDrainSignal =
  | 'live' // file names my color — I am the active worker
  | 'retired' // file names another color AND its flip is at/after my start
  | 'fresh-boot' // mismatch, but the flip PREDATES my start (I am the incoming color)
  | 'no-signal' // no file: guard inert (box C / self-host / dev / pre-first-flip)
  | 'unknown' // file present but unreadable or not a legal color (torn write) — fail-closed tick, no latch
  | 'disabled'; // this worker has no BG_COLOR — guard inert

/** Resolve the signal file path (env-overridable like WORKER_DRAIN_FILE). */
export function workerActiveColorFile(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.WORKER_ACTIVE_COLOR_FILE || '').trim() || WORKER_ACTIVE_COLOR_FILE_DEFAULT;
}

/** This worker's own blue-green color ('' when unset — guard disabled). */
export function workerOwnColor(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.BG_COLOR || '').trim().toLowerCase();
}

/**
 * The retirement rule, PURE (table-driven tests pin every branch).
 * `file` is the parsed signal: content (a legal color) + mtimeMs (the flip
 * time). null when the file is absent.
 */
export function workerRetirementSignal(input: {
  color: string;
  file: { color: string; mtimeMs: number } | null;
  startedAtMs: number;
}): ClaimDrainSignal {
  const color = String(input.color || '').trim().toLowerCase();
  if (!color || !LEGAL_COLORS.has(color)) return 'disabled';
  if (!input.file) return 'no-signal';
  const fileColor = String(input.file.color || '').trim().toLowerCase();
  if (!LEGAL_COLORS.has(fileColor)) return 'unknown';
  if (!Number.isFinite(input.file.mtimeMs) || !Number.isFinite(input.startedAtMs)) return 'unknown';
  if (fileColor === color) return 'live';
  // Mismatch. Only a flip AT/AFTER this worker's own start retires it: a
  // write that predates the start belongs to an EARLIER deploy, which makes
  // this worker the incoming color of the CURRENT deploy (its flip to this
  // color is still minutes away, behind the did-it-work window). Without
  // this clause every newly deployed worker would park itself on boot.
  if (input.file.mtimeMs < input.startedAtMs) return 'fresh-boot';
  return 'retired';
}

export interface ClaimDrainGuard {
  /** May this worker claim right now? false = zero new claims this tick. */
  allowsClaims(): boolean;
  /** The latch: a worker that has read its own retirement, ever. One-way. */
  latched(): boolean;
  /** The last computed signal (for tests + logging). */
  lastSignal(): ClaimDrainSignal | 'never-read';
}

export interface ClaimDrainGuardOpts {
  env?: NodeJS.ProcessEnv;
  /** Process start epoch-ms — defaults to the module-load time of the guard. */
  startedAtMs?: number;
  /** Fired exactly once, synchronously inside the check that latched. The
   * worker wires this to its park path (deferred — see worker.ts). */
  onRetired?: (info: { color: string; activeColor: string; flippedAtMs: number }) => void;
  /** Injectable fs for tests (defaults to the real fs). */
  fsStat?: (path: string) => { mtimeMs: number };
  fsRead?: (path: string) => string;
}

/**
 * Build the guard a worker consults before EVERY claim. Reads are
 * best-effort, per-check (a local read-only file — microseconds); every
 * failure mode maps to a signal above, never to an exception.
 * Kill switch: WORKER_CLAIM_DRAIN_GUARD_DISABLED=1 (claims always allowed —
 * restores pre-ticket behavior for an operator who needs it).
 */
export function startClaimDrainGuard(opts: ClaimDrainGuardOpts = {}): ClaimDrainGuard {
  const env = opts.env ?? process.env;
  const ownColor = workerOwnColor(env);
  const path = workerActiveColorFile(env);
  const startedAtMs = opts.startedAtMs ?? Date.now();
  const stat = opts.fsStat ?? ((p: string) => fs.statSync(p));
  const read = opts.fsRead ?? ((p: string) => fs.readFileSync(p, 'utf8'));
  const killSwitchOff = String(env.WORKER_CLAIM_DRAIN_GUARD_DISABLED || '').trim() === '1';

  let latched = false;
  let last: ClaimDrainSignal | 'never-read' = 'never-read';
  let loggedInert = false;
  let lastUnknownWarnAt = 0;

  const readSignal = (): { signal: ClaimDrainSignal; file?: { color: string; mtimeMs: number } } => {
    let mtimeMs: number;
    try {
      mtimeMs = stat(path).mtimeMs;
    } catch (err: any) {
      if (err?.code === 'ENOENT') return { signal: 'no-signal' };
      return { signal: 'unknown' }; // stat failed otherwise — cannot prove liveness
    }
    if (!Number.isFinite(mtimeMs)) return { signal: 'unknown' };
    let content: string;
    try {
      content = read(path);
    } catch {
      return { signal: 'unknown' };
    }
    const fileColor = String(content || '').trim().toLowerCase();
    if (!LEGAL_COLORS.has(fileColor)) {
      // A torn `tee` write (truncate→rewrite) reads as '' or a partial word;
      // anything that is not exactly a color is UNPROVEN, never a retirement.
      return { signal: 'unknown' };
    }
    return { signal: workerRetirementSignal({ color: ownColor, file: { color: fileColor, mtimeMs }, startedAtMs }), file: { color: fileColor, mtimeMs } };
  };

  return {
    allowsClaims(): boolean {
      if (killSwitchOff) return true;
      if (latched) return false;
      if (!ownColor || !LEGAL_COLORS.has(ownColor)) return true; // disabled: no legal BG_COLOR (box C / self-host / dev)
      const { signal, file } = readSignal();
      last = signal;
      switch (signal) {
        case 'live':
        case 'fresh-boot':
          return true;
        case 'no-signal':
          // Log ONCE per process: an operator whose box never gets a signal
          // (missing mount, wrong path) must be able to see the guard is
          // inert from the logs, not discover it in the next incident.
          if (!loggedInert) {
            loggedInert = true;
            logger.info(`coding worker claim-drain guard: no active-color file at ${path} (guard inert until a deploy writes one; BG_COLOR=${ownColor})`);
          }
          return true;
        case 'unknown':
          // Fail closed for THIS tick only (no latch): a signal that cannot
          // be proven must not let claims through, but a transient torn read
          // must not park a healthy worker either.
          if (Date.now() - lastUnknownWarnAt > 60_000) {
            lastUnknownWarnAt = Date.now();
            logger.warn(`coding worker claim-drain guard: active-color file ${path} unreadable or not a color — pausing claims this tick (fail-closed, no latch)`);
          }
          return false;
        case 'retired': {
          latched = true;
          logger.warn(
            `coding worker claim-drain guard ENGAGED: my color ${ownColor} was retired by the flip to ${file?.color} at ${new Date(file?.mtimeMs ?? Date.now()).toISOString()} — zero new claims; in-flight runs finish in place (mishap 0ccf227b, ticket 41b65cc8)`,
          );
          try {
            opts.onRetired?.({ color: ownColor, activeColor: file?.color ?? 'unknown', flippedAtMs: file?.mtimeMs ?? Date.now() });
          } catch (err: any) {
            logger.error(`coding worker claim-drain guard: onRetired hook failed (claims stay blocked): ${err?.message ?? err}`);
          }
          return false;
        }
        default:
          // 'disabled' (no BG_COLOR) is short-circuited above; treat any
          // future signal value as claim-allowed rather than parking the
          // fleet on an unhandled enum member.
          return true;
      }
    },
    latched: () => latched,
    lastSignal: () => last,
  };
}
