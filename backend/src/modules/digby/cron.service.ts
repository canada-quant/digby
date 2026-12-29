/**
 * Durable cron (Phase 3) — the five former in-process web crons + the
 * agent-run reaper now fire from the WORKER, claimed out of Postgres.
 *
 * WHY: the Phase-1/2 worker tier made coding RUNS deploy-proof, but the web
 * process still owned the recurring BACKGROUND sweeps (news prefetch, feed
 * refresh, memory dream, container/worktree reapers) as floating setIntervals.
 * A deploy killed them mid-flight and, worse, nothing recorded when they last
 * fired — an unnoticed crash-loop meant silently-stale news/feeds/memory.
 *
 * HOW: one `cron_jobs` row per job. A worker boot REGISTERs each job (upsert
 * that never clobbers nextRunAt/lastFiredAt). A 5 s tick CLAIMS the oldest due
 * enabled job with a guarded updateMany (id + still-due + lease-free), setting
 * a 10-min lease + workerId — exactly one worker across blue/green overlap or
 * replicas wins; the loser's count=0 makes it try again next tick. The handler
 * runs AWAITED; finishCronJob then re-anchors nextRunAt = now + intervalSec at
 * FINISH time and clears the lease.
 *
 * Misfire catch-up: after downtime nextRunAt is in the past, so the job is due
 * immediately and fires EXACTLY ONCE (finish-time anchoring means no
 * thundering-herd replay of every missed interval). A worker crash mid-handler
 * is covered by the 10-min lease: another worker re-claims after expiry and
 * the sweep runs again (each sweep's own Redis-NX dedupe, kept from the
 * in-process era, bounds any true duplicate during the deploy overlap).
 */

import prisma from '../../config/database';
import logger from '../../utils/logger';

/** How long a claimed job is owned before another worker may re-claim it. */
export const CRON_LEASE_MS = 10 * 60 * 1000;

export interface CronJobRow {
  id: string;
  intervalSec: number;
}

/**
 * Register (idempotent upsert) one job. Called by the worker at boot for each
 * job it serves. Re-registration updates ONLY intervalSec — it must NOT
 * clobber nextRunAt/lastFiredAt (a worker reboot is not a firing); a fresh row
 * starts due one interval from now.
 */
function sanitizeCronStatus(raw: string): string {
  const clean = String(raw ?? '').replace(/\u0000/g, '');
  if (clean.length <= 200) return clean;
  let end = 200;
  const prev = clean.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return clean.slice(0, end);
}

function safeIntervalSec(v: number): number {
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 60;
}

function errMsg(err: any): string {
  return String(err?.message ?? err ?? 'unknown error');
}

export async function registerCronJob(id: string, intervalSec: number): Promise<void> {
  const safeSec = safeIntervalSec(intervalSec);
  await prisma.cronJob.upsert({
    where: { id },
    update: { intervalSec: safeSec },
    create: { id, intervalSec: safeSec, nextRunAt: new Date(Date.now() + safeSec * 1000) },
  });
}

/**
 * Retire ORPHANED cron rows (audit 2026-10-08 W3-4 — plumbing F10): a job
 * that left the code keeps its row forever — `box-health` moved into the
 * in-process infra-watch reporter on 2026-09-18 and its row still says
 * nextRunAt 2026-09-18, so every cron-lag view read 20 days stale. A row is
 * retired (deleted) only when its id is in NO worker's job list (`knownIds`
 * = the code's FULL list, never a box-filtered one), it is lease-free, and it
 * has been overdue for `staleMs` (default 7 d) — a job a newer colour just
 * added is never fresh-and-unknown for 7 days, so a blue/green overlap can
 * never delete a live job. Never throws; returns the retired ids. Kill switch
 * CRON_ORPHAN_GC_DISABLED=1.
 */
export const CRON_ORPHAN_STALE_MS = 7 * 24 * 60 * 60 * 1000;
export async function retireOrphanCronJobs(knownIds: ReadonlyArray<string>, opts?: { staleMs?: number; now?: Date }): Promise<string[]> {
  if (String(process.env.CRON_ORPHAN_GC_DISABLED ?? '').trim() === '1') return [];
  if (!knownIds.length) return []; // an empty list would read every row as an orphan
  try {
    const now = opts?.now ?? new Date();
    const staleMs = opts?.staleMs !== undefined && Number.isFinite(opts.staleMs) && opts.staleMs > 0
      ? opts.staleMs
      : CRON_ORPHAN_STALE_MS;
    const cutoff = new Date(now.getTime() - staleMs);
    const orphans = await prisma.cronJob.findMany({
      where: {
        id: { notIn: [...knownIds] },
        nextRunAt: { lt: cutoff },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
      },
      select: { id: true, nextRunAt: true, lastFiredAt: true },
      take: 50,
    });
    if (!orphans.length) return [];
    const ids = orphans.map((o) => o.id);
    await prisma.cronJob.deleteMany({ where: { id: { in: ids }, nextRunAt: { lt: cutoff } } });
    logger.info(`cron: retired ${ids.length} orphaned job row(s) no worker serves (overdue > ${Math.round((opts?.staleMs ?? CRON_ORPHAN_STALE_MS) / 86_400_000)} d): ${ids.join(', ')}`);
    try {
      const m = await import('./platform/loop-metrics.service');
      m.recordLoopMetric({
        kind: 'cron_orphan_retired',
        value: ids.length,
        meta: { ids, nextRunAt: orphans.map((o) => o.nextRunAt?.toISOString?.() ?? null) },
      });
    } catch { /* telemetry never blocks the GC */ }
    return ids;
  } catch (err: any) {
    logger.warn(`cron: orphan GC failed (non-fatal): ${err?.message ?? err}`);
    return [];
  }
}

/**
 * Claim the oldest due, enabled, lease-free job for `workerId`. The pick is
 * made atomic by a guarded updateMany (id + still-due + lease-free predicates)
 * — count === 1 means THIS worker won the lease; count === 0 means another
 * worker claimed it first (or it finished between pick and claim) → null.
 */
export async function claimDueCronJob(workerId: string, onlyIds?: ReadonlyArray<string>): Promise<CronJobRow | null> {
  const now = new Date();
  const leaseFree = { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] };
  // onlyIds scopes the CLAIM to the jobs this worker actually serves
  // (2026-09-08 session-history-sync incident, pass #2: box A's cron-only
  // worker had the job filtered from its REGISTRATION list, but this claim
  // read the whole table and A's handler map still carried the entry — so A
  // kept claiming + running a workspace-volume-bound sweep against its stale
  // mirrors, 8/25 sessions failing every firing it won. A registration filter
  // alone can never fence a job: the claim itself must be limited to the
  // worker's own list. Absent = claim anything (old behavior for tests).
  const idScope = onlyIds ? { id: { in: [...onlyIds] } } : {};
  const due = await prisma.cronJob.findFirst({
    where: { enabled: true, nextRunAt: { lte: now }, ...leaseFree, ...idScope },
    orderBy: { nextRunAt: 'asc' },
    select: { id: true, intervalSec: true },
  });
  if (!due) return null;
  const claim = await prisma.cronJob.updateMany({
    where: { id: due.id, enabled: true, nextRunAt: { lte: now }, ...leaseFree },
    data: { leaseExpiresAt: new Date(now.getTime() + CRON_LEASE_MS), workerId },
  });
  if (claim.count !== 1) return null; // another worker won the race
  return { id: due.id, intervalSec: due.intervalSec };
}

/**
 * Lease heartbeat (2026-10-19). A handler that runs longer than CRON_LEASE_MS
 * (the hourly worktree reaper on a full disk) used to lose its lease
 * mid-pass, and another worker claimed the same job and ran a concurrent
 * pass. The live handler now renews its own lease every CRON_LEASE_MS/3 —
 * but only up to CRON_LEASE_MAX_HOLD_MS from the claim. A HUNG handler stops
 * renewing at that ceiling and its lease expires as before (an earlier
 * unbounded draft would have held a hung job forever). A crashed process
 * stops renewing at once. Kill switch CRON_LEASE_HEARTBEAT_DISABLED=1.
 */
export const CRON_LEASE_MAX_HOLD_MS = 2 * 60 * 60 * 1000;

/** Push a live claim's lease forward; false when the row is no longer ours. */
export function renewCronLease(id: string, workerId: string, leaseMs: number = CRON_LEASE_MS): Promise<boolean> {
  const boundedLeaseMs = Number.isFinite(leaseMs) && leaseMs > 0 ? Math.min(Math.floor(leaseMs), 2_147_483_647) : CRON_LEASE_MS;
  return prisma.cronJob.updateMany({
    where: { id, workerId },
    data: { leaseExpiresAt: new Date(Date.now() + boundedLeaseMs) },
  }).then((claim) => claim.count === 1);
}

export function startCronLeaseHeartbeat(
  id: string,
  workerId: string,
  opts: { leaseMs?: number; maxHoldMs?: number; now?: () => number } = {},
): { stop: () => void } {
  const noop = { stop: () => {} };
  if (process.env.CRON_LEASE_HEARTBEAT_DISABLED === '1') return noop;
  const leaseMs = opts.leaseMs !== undefined && Number.isFinite(opts.leaseMs) && opts.leaseMs > 0 ? opts.leaseMs : CRON_LEASE_MS;
  const maxHoldMs = opts.maxHoldMs !== undefined && Number.isFinite(opts.maxHoldMs) && opts.maxHoldMs > 0 ? opts.maxHoldMs : CRON_LEASE_MAX_HOLD_MS;
  const now = opts.now ?? Date.now;
  const claimedAt = now();
  let stopped = false;
  let inFlight = 0;
  const periodMs = Math.min(Math.max(1000, Math.floor(leaseMs / 3)), 2_147_483_647);
  const timer = setInterval(() => {
    if (stopped || inFlight >= 2) return;
    // Never extend the lease past the hold ceiling: the last renewal may
    // carry it at most to claimedAt + maxHoldMs.
    const remaining = claimedAt + maxHoldMs - now();
    if (remaining <= 0) {
      stopped = true;
      clearInterval(timer);
      logger.warn(`cron lease heartbeat: job '${id}' still running after ${Math.round(maxHoldMs / 60000)} min — no longer renewing its lease (it can be re-claimed once the lease expires)`);
      return;
    }
    inFlight += 1;
    void renewCronLease(id, workerId, Math.min(leaseMs, remaining)).then(
      (held) => {
        inFlight -= 1;
        if (!held) { stopped = true; clearInterval(timer); }
      },
      () => {
        inFlight -= 1; /* DB blip — the next tick retries */
      },
    );
  }, periodMs);
  (timer as any).unref?.();
  return { stop: () => { stopped = true; clearInterval(timer); } };
}

/**
 * Record a firing's outcome and re-arm the job. nextRunAt is anchored at
 * FINISH time (now + intervalSec), so a job that fell due during downtime
 * fires exactly once on catch-up and then resumes its normal cadence — the
 * missed intervals are never replayed. lastStatus is truncated to 200 chars.
 * When `workerId` is provided, refuses to clobber a lease that has already
 * been re-claimed by another worker.
 */
export async function finishCronJob(id: string, ok: boolean, status: string, workerId?: string): Promise<void> {
  const now = new Date();
  const job = await prisma.cronJob.findUnique({ where: { id }, select: { intervalSec: true, workerId: true } });
  if (!job) return; // row deleted out from under us — nothing to re-arm
  if (workerId !== undefined && job.workerId != null && job.workerId !== workerId) {
    logger.warn(`cron: skipping finishCronJob('${id}') — lease now owned by ${job.workerId} (not ${workerId})`);
    return;
  }
  const intervalSec = safeIntervalSec(job.intervalSec);
  await prisma.cronJob.update({
    where: { id },
    data: {
      lastFiredAt: now,
      lastStatus: sanitizeCronStatus(`${ok ? '' : 'ERROR: '}${status}`),
      leaseExpiresAt: null,
      workerId: null,
      nextRunAt: new Date(now.getTime() + intervalSec * 1000),
    },
  });
}

export interface CronLoopHandle {
  stop: () => void;
  /** Stop claiming new jobs and await in-flight cron handlers up to `timeoutMs` (default 30s). */
  stopAndDrain?: (timeoutMs?: number) => Promise<void>;
}

/**
 * Re-register ALL served jobs this often (Phase-3 review H2): boot
 * registration in worker.ts is only the FAST path — a transient DB blip during
 * deploy churn could otherwise drop a job's row for good and its sweep would
 * silently never fire again (the failure mode Phase 3 exists to fix).
 * registerCronJob is upsert-shaped and its update touches ONLY intervalSec, so
 * re-registration never re-arms a job or erases its fire history. Throttled to
 * 15 min so workers don't run redundant serial upserts every minute.
 */
export const CRON_REREGISTER_MS = 15 * 60_000;

/** Default bounded concurrency for executing due durable cron handlers. */
export const CRON_MAX_CONCURRENT_DEFAULT = 4;

/**
 * The worker-side loop: every tick claims due jobs up to `maxConcurrent`
 * (default 4) and runs their handlers concurrently while tracking them in
 * `inFlight` (so one slow sweep never head-of-line blocks unrelated crons).
 * A throwing handler marks the job failed (its nextRunAt still advances) and
 * NEVER kills the loop; a claimed id with no handler is marked failed 'no
 * handler' (defends the jobs/handlers tables drifting apart).
 * Every CRON_REREGISTER_MS the tick first re-registers every job in `jobs`
 * (best-effort, per-job) so the table self-heals after a failed boot
 * registration (H2).
 */
export function startCronLoop(
  workerId: string,
  handlers: Record<string, () => Promise<void | string>>,
  jobs: ReadonlyArray<{ id: string; intervalSec: number }>,
  tickMs = 5_000,
  opts?: {
    /**
     * Claim-side drain gate (ticket 41b65cc8): when provided and returning
     * false, this loop takes ZERO new firings — a worker whose blue-green
     * color a later deploy's flip retired must not claim crons either (the
     * mishap worker kept winning cron claim races ~47 min with pre-deploy
     * code). The worker passes its claim-drain guard here.
     */
    shouldClaim?: () => boolean;
    /** Max concurrent in-flight cron handlers on this worker (default 4). */
    maxConcurrent?: number;
  },
): CronLoopHandle {
  let stopped = false;
  let ticking = false;
  const safeTickMs = Number.isFinite(tickMs) && tickMs > 0 ? Math.min(Math.floor(tickMs), 2_147_483_647) : 5_000;
  const maxConcurrent = opts?.maxConcurrent !== undefined && Number.isFinite(opts.maxConcurrent) && opts.maxConcurrent >= 1
    ? Math.floor(opts.maxConcurrent)
    : CRON_MAX_CONCURRENT_DEFAULT;
  const jobIds = jobs.map(j => j.id); // the claim scope — this worker's own list, nothing else
  // The clock (not a tick count) decides re-registration, so any tickMs —
  // including the tiny ticks tests use — re-registers on the same cadence.
  let lastRegister = Date.now();
  const inFlight = new Set<Promise<void>>();
  let activeTickPromise: Promise<void> | null = null;

  const runClaimedJob = async (job: CronJobRow): Promise<void> => {

    const handler = Object.prototype.hasOwnProperty.call(handlers, job.id) ? handlers[job.id] : undefined;
    if (typeof handler !== 'function') {
      logger.warn(`cron loop ${workerId}: claimed job '${job.id}' has no handler — marking failed`);
      await finishCronJob(job.id, false, 'no handler', workerId)
        .catch(err => logger.warn(`cron loop ${workerId}: finish(${job.id}) failed: ${errMsg(err)}`));
      return;
    }

    const started = Date.now();
    // Stopped BEFORE finishCronJob so a late renewal cannot revive the
    // cleared lease.
    const heartbeat = startCronLeaseHeartbeat(job.id, workerId);
    try {
      const ret = await handler();
      heartbeat.stop();
      const status = typeof ret === 'string' && ret.trim() ? ret : 'ok';
      logger.info(`cron loop ${workerId}: job '${job.id}' ok in ${Date.now() - started}ms${status !== 'ok' ? ` (${status})` : ''}`);
      await finishCronJob(job.id, true, status, workerId)
        .catch(err => logger.warn(`cron loop ${workerId}: finish(${job.id}) failed: ${errMsg(err)}`));
    } catch (err: any) {
      heartbeat.stop();
      logger.error(`cron loop ${workerId}: job '${job.id}' failed after ${Date.now() - started}ms: ${errMsg(err)}`);
      await finishCronJob(job.id, false, errMsg(err), workerId)
        .catch(fErr => logger.warn(`cron loop ${workerId}: finish(${job.id}) failed: ${errMsg(fErr)}`));
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    // H2: self-healing registration. lastRegister advances BEFORE the upserts
    // so a failing database is retried on the NEXT INTERVAL rather than
    // hammered every tick; each job's upsert is individually best-effort.
    if (Date.now() - lastRegister >= CRON_REREGISTER_MS) {
      lastRegister = Date.now();
      for (const job of jobs) {
        if (stopped) return;
        await registerCronJob(job.id, job.intervalSec)
          .catch(err => logger.warn(`cron loop ${workerId}: re-register '${job.id}' failed (retrying next interval): ${errMsg(err)}`));
      }
    }

    while (!stopped && inFlight.size < maxConcurrent) {
      // Claim-side drain gate (ticket 41b65cc8): a retired worker takes ZERO
      // new firings here too. The re-registration above stays UNGATED on
      // purpose — it upserts intervalSec only (re-arms nothing), so the table
      // keeps self-healing while the healthy workers claim.
      if (opts?.shouldClaim && !opts.shouldClaim()) return;

      let job: CronJobRow | null = null;
      try {
        // Claim ONLY the jobs in this worker's list — see claimDueCronJob's
        // onlyIds note (a 0-slot worker must never claim workspace-bound jobs).
        job = await claimDueCronJob(workerId, jobIds);
      } catch (err: any) {
        // DB hiccup: end this tick — the loop stays alive and retries next tick.
        logger.error(`cron loop ${workerId}: claim failed (retrying next tick): ${errMsg(err)}`);
        return;
      }
      if (!job) return;

      // Ticket 41b65cc8 race-tightening — also covers stop() called mid-claim.
      if (stopped || (opts?.shouldClaim && !opts.shouldClaim())) {
        logger.warn(`cron loop ${workerId}: job '${job.id}' claimed while ${stopped ? 'stopping' : 'retiring'} — lease released for a healthy worker (ticket 41b65cc8)`);
        await prisma.cronJob.update({
          where: { id: job.id },
          data: { leaseExpiresAt: null, workerId: null },
        }).catch(err => logger.warn(`cron loop ${workerId}: lease release for '${job.id}' failed (${errMsg(err)}) — its 10-min expiry re-arms it`));
        return;
      }

      const claimedJob = job;
      const task: Promise<void> = runClaimedJob(claimedJob)
        .catch(err => {
          logger.error(`cron loop ${workerId}: unexpected handler error for '${claimedJob.id}': ${errMsg(err)}`);
        })
        .finally(() => { inFlight.delete(task); });
      inFlight.add(task);
    }
  };

  const fire = () => {
    if (ticking || stopped) return; // no re-entrant claim ticks
    ticking = true;
    const p: Promise<void> = tick()
      .catch(err => {
        logger.error(`cron loop ${workerId}: unexpected tick error: ${errMsg(err)}`);
      })
      .finally(() => {
        ticking = false;
        if (activeTickPromise === p) activeTickPromise = null;
      });
    activeTickPromise = p;
  };

  logger.info(`cron loop ${workerId} started (${Object.keys(handlers).length} jobs, tick ${safeTickMs}ms, maxConcurrent ${maxConcurrent})`);
  fire(); // claim immediately — a due job (e.g. post-deploy catch-up) shouldn't wait
  const timer = setInterval(fire, safeTickMs);
  (timer as any).unref?.();

  const stop = () => {
    stopped = true;
    clearInterval(timer);
    // A handler in flight finishes on its own; use stopAndDrain() on graceful
    // shutdown to wait for in-flight handlers before exiting.
  };

  const stopAndDrain = async (timeoutMs = 30_000): Promise<void> => {
    stop();
    const pending: Promise<void>[] = [...inFlight];
    if (activeTickPromise) pending.push(activeTickPromise);
    if (pending.length === 0) return;
    const bound = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? Math.floor(timeoutMs) : 30_000;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(pending).then(async () => {
          // If activeTickPromise launched a job right before stopped flipped, wait for it too.
          if (inFlight.size > 0) await Promise.allSettled([...inFlight]);
        }),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, bound);
          (drainTimer as any).unref?.();
        }),
      ]);
    } finally {
      if (drainTimer) clearTimeout(drainTimer);
    }
  };

  return { stop, stopAndDrain };
}
