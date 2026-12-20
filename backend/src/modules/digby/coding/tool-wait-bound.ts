/**
 * THE WAIT BOUND on an in-flight read (2026-11-24, follow-up to the plain-chat time limit —
 * chat-agent/foreground-budget.ts).
 *
 * WHAT THE LIVE CHECK MEASURED. The first production run of the time limit (2026-11-24 00:26Z) split both
 * slow turns correctly — and both still took four minutes on screen (227.8 s and 240.5 s against a 45 s limit).
 * The limit acted only BETWEEN steps, and each of those turns made ONE `web_pipe` call that ran 206–211 s:
 * the loop awaited it, so nothing could fire until it came back. The same wait is why a message typed during
 * a background round was queued instead of answered — a cancelled run cannot stop while its loop is parked
 * on a tool call.
 *
 * WHAT THIS DOES. While the loop waits on a read it now also watches two things, and stops WAITING (the
 * read itself is never cancelled — it has no side effect to undo and it simply finishes on its own):
 *   1. the caller's TIME LIMIT for this call (`cutAt`, absolute ms) — the loop gets a short note in place of
 *      the result, the next step boundary ends the tool rounds, and the model answers with what it holds;
 *   2. the run being CANCELLED (a Stop, or a newer user message preempting a background round) — the loop
 *      moves on at once so the run can end.
 * A read that has not been started when the limit has already passed is not started at all.
 *
 * READS ONLY — the web reads, and (2026-11-26, FB-1 lever 1, todo bc85d6b1) every read-only CONNECTOR read.
 * Walking away from a call is safe only when nothing depends on having seen its result: a send, a write, a
 * spawn, a shell command, a browser or computer session must be waited out — the model that never saw the
 * receipt would run it again. The web set stays closed and small (search, page reads, the two research
 * pipes); the connector set is DERIVED from the static registry (integration-tool-schema.ts) so it can only
 * hold reads — the registry's name list is reads PLUS the write schemas it pushes in at load when their
 * disable switches are off, so the derivation SUBTRACTS INTEGRATION_WRITE_TOOL_NAMES (the complete write
 * set: Google + connector + Microsoft) and a write can never land here; `mcp_*` tools stay out (their
 * read/write class is a per-server manifest fact, not registry data). A tool outside the set is awaited
 * exactly as before.
 *
 * Pure: no I/O — the one import is the static connector tool-name registry (string constants). The caller
 * owns the tool promise, the text of the note and the metric row.
 * Kill switches: TOOL_WAIT_BOUND_DISABLED=1 — every tool call is awaited to its own end, as before;
 * TOOL_WAIT_CONNECTOR_READS_DISABLED=1 — connector reads are awaited to their own end again (the 2026-11-24
 * web-only behaviour restored) without touching the rest of the bound.
 */
import { INTEGRATION_TOOL_NAMES, INTEGRATION_WRITE_TOOL_NAMES, MICROSOFT_TOOL_NAMES, MICROSOFT_WRITE_TOOL_NAMES } from './integration-tool-schema';

export const TOOL_WAIT_BOUND_DISABLED_ENV = 'TOOL_WAIT_BOUND_DISABLED';

export function toolWaitBoundDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env[TOOL_WAIT_BOUND_DISABLED_ENV] ?? '').trim() === '1';
}

export const TOOL_WAIT_CONNECTOR_READS_DISABLED_ENV = 'TOOL_WAIT_CONNECTOR_READS_DISABLED';

/**
 * 2026-11-26 (FB-1 lever 1, todo bc85d6b1 / goal 3f4df430): read-only CONNECTOR reads join the wait bound, behind
 * their own kill switch so the extension is revertible without touching the 2026-11-24 web-only behaviour. The
 * diagnosis that put it here: the plain-chat time limit acts only BETWEEN steps, and a connector read in flight
 * at the lookup window was waited out in full under the 15-minute hard timeout — a 60 s connector call starting
 * at t≈25 s pushed the first eligible step boundary to ≈85 s and the turn settled far past its cap (the
 * cap-overshoot arm of the 2026-11-26 budget misses: 22 of 28). Walking away is safe for exactly the reason it
 * is safe for a web read: the call has no side effect this wait gates — no write, no send — so walking away
 * loses nothing the model needed (two members fire settings-gated side channels of their own — gmail_get_attachment's
 * knowledge-base auto-ingest and mac_calendar_list_events' macOS consent prompt — but neither is gated by this
 * wait, so abandoning it neither loses nor duplicates them), the model gets the caller's note instead, and the
 * read's real result still lands with the caller's late-lookup sink for the background round to use.
 */
export function toolWaitConnectorReadsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env[TOOL_WAIT_CONNECTOR_READS_DISABLED_ENV] ?? '').trim() === '1';
}

/**
 * The web reads the wait bound was born with (2026-11-24): a closed 8-name set.
 * `browser_task` / `computer_task` are deliberately absent — they can click, type and submit.
 */
export const WAIT_BOUNDED_WEB_TOOLS: ReadonlySet<string> = new Set([
  'web_pipe', 'youtube_pipe', 'search_engine', 'web_search', 'web_fetch',
  'scrape_as_markdown', 'scrape_as_html', 'scrape_batch',
]);

/**
 * The read-only CONNECTOR reads (2026-11-26): every connector READ of the static registry, DERIVED so the
 * schema cannot drift the set. INTEGRATION_TOOL_NAMES is NOT pure reads — the registry pushes the Google,
 * connector and (feature-allowed) Microsoft WRITE schemas into INTEGRATION_TOOL_SCHEMA at module load when
 * their disable switches are off — so the derivation subtracts INTEGRATION_WRITE_TOOL_NAMES (the complete
 * write set) and then adds the Microsoft READS from their own list: a write can never land here, whichever
 * way the load-time pushes went. `mcp_*` tools are deliberately absent (per-server manifest class, not
 * registry data).
 */
export const WAIT_BOUNDED_CONNECTOR_READS: ReadonlySet<string> = new Set([
  ...INTEGRATION_TOOL_NAMES.filter((n) => !INTEGRATION_WRITE_TOOL_NAMES.has(n)),
  ...MICROSOFT_TOOL_NAMES.filter((n) => !MICROSOFT_WRITE_TOOL_NAMES.includes(n)),
]);

/** The full wait-bounded set: the web reads plus the read-only connector reads. */
export const WAIT_BOUNDED_TOOLS: ReadonlySet<string> = new Set([...WAIT_BOUNDED_WEB_TOOLS, ...WAIT_BOUNDED_CONNECTOR_READS]);

export function isWaitBoundedTool(name: unknown): boolean {
  return typeof name === 'string' && WAIT_BOUNDED_TOOLS.has(name);
}

export function isWaitBoundedWebTool(name: unknown): boolean {
  return typeof name === 'string' && WAIT_BOUNDED_WEB_TOOLS.has(name);
}

/**
 * The loop's runtime decision (agent.ts): a web read is always bounded; a read-only connector read is bounded
 * unless TOOL_WAIT_CONNECTOR_READS_DISABLED is armed — which restores the 2026-11-24 web-only wait without
 * touching TOOL_WAIT_BOUND_DISABLED (that one still disables the whole bound). Pure apart from the env read.
 */
export function waitBoundedToolDecision(name: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isWaitBoundedWebTool(name)) return true;
  return !toolWaitConnectorReadsDisabled(env) && typeof name === 'string' && WAIT_BOUNDED_CONNECTOR_READS.has(name);
}

/** How often the wait re-checks the limit and the cancel flag. */
export const TOOL_WAIT_POLL_MS = 250;

export type ToolWaitOutcome<T> =
  | { kind: 'done'; result: T }
  /** The caller's time limit arrived first; the read is still running. */
  | { kind: 'time_limit'; waitedMs: number }
  /** The run was cancelled first; the read is still running. */
  | { kind: 'cancelled'; waitedMs: number };

export interface ToolWaitOptions {
  /** Absolute time (ms) after which the loop stops waiting; null / undefined = no time limit. */
  cutAt?: number | null;
  /** True once the run is cancelled; absent = no cancel watch. */
  isCancelled?: () => boolean;
  now?: () => number;
  pollMs?: number;
}

/**
 * Wait for `work`, but no longer than the time limit and not past a cancel (work that has already
 * settled always wins, even with the limit in the past). The tool's own result
 * comes back through `kind: 'done'` untouched; a rejection of `work` rejects this promise as before.
 * Once the wait is abandoned a later rejection of `work` is swallowed (nobody is left to see it).
 */
export function raceToolWait<T>(work: Promise<T>, opts: ToolWaitOptions = {}): Promise<ToolWaitOutcome<T>> {
  const MAX_TIMER_MS = 2_147_483_647;
  const rawNow = opts.now ?? (() => Date.now());
  const now = (): number => {
    try { const v = rawNow(); return Number.isFinite(v) ? v : Date.now(); } catch { return Date.now(); }
  };
  const rawPoll = opts.pollMs;
  const pollMs = typeof rawPoll === 'number' && Number.isFinite(rawPoll)
    ? Math.min(Math.max(10, Math.floor(rawPoll)), MAX_TIMER_MS)
    : TOOL_WAIT_POLL_MS;
  const cutAt = typeof opts.cutAt === 'number' && Number.isFinite(opts.cutAt) ? opts.cutAt : null;
  const cancelled = (): boolean => {
    try { return opts.isCancelled?.() === true; } catch { return false; }
  };
  if (cutAt === null && !opts.isCancelled) return work.then((result) => ({ kind: 'done' as const, result }));
  const t0 = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const watch = new Promise<ToolWaitOutcome<T>>((resolve) => {
    const tick = () => {
      if (settled) return;
      const cur = now();
      if (cancelled()) { resolve({ kind: 'cancelled', waitedMs: Math.max(0, cur - t0) }); return; }
      if (cutAt !== null && cur >= cutAt) { resolve({ kind: 'time_limit', waitedMs: Math.max(0, cur - t0) }); return; }
      const untilCut = cutAt === null ? pollMs : Math.min(MAX_TIMER_MS, Math.max(1, cutAt - cur));
      timer = setTimeout(tick, Math.min(pollMs, untilCut));
      (timer as any).unref?.();
    };
    // The first check runs on the next macrotask, never synchronously: a read that has ALREADY finished (a
    // pre-started parallel read consumed after the limit passed) must hand back its result, not a time-limit note.
    timer = setTimeout(tick, 0);
    (timer as any).unref?.();
  });
  const done = work.then((result) => ({ kind: 'done' as const, result }));
  return Promise.race([done, watch]).then(
    (outcome) => {
      settled = true;
      if (timer) clearTimeout(timer);
      if (outcome.kind !== 'done') work.catch(() => { /* abandoned — nobody is waiting on it */ });
      return outcome;
    },
    (err) => {
      settled = true;
      if (timer) clearTimeout(timer);
      throw err;
    },
  );
}

/** What the loop records in place of a result when a cancel ended the wait (the run is ending; nobody reads it). */
export const TOOL_WAIT_CANCELLED_RESULT = '(Stopped — this lookup was still running when the run was stopped; its result was not read.)';

/** The per-call limit a caller hands the loop: when to stop waiting, and what to tell the model. */
export interface ToolWaitLimit {
  /** Absolute time (ms) after which the loop stops waiting on this call. */
  cutAt: number;
  /** The note that stands in for the result. `started` false = the call was never started. */
  note: (started: boolean) => string;
}
