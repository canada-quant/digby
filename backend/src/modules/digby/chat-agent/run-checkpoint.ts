/**
 * A CHAT RUN CONTINUES WHERE IT WAS WHEN ITS PROCESS IS REPLACED (2026-11-24, owner: "fix research being cut by
 * deploys, all background tasks as well — deploys must not kill people's work or make us pay twice for
 * half-finished work").
 *
 * WHAT WAS MEASURED. Two research runs on production took 59 and 88 minutes. A deploy waits at most 25 minutes for
 * work in flight on the process it replaces and then stops it; the run is re-queued and STARTS AGAIN FROM THE TOP —
 * every model call and every lookup paid a second time. The same happens to a background round a user message
 * paused, to a run killed with its box, and to a run the lost-research sweep restarts (research-rearm.ts). The
 * coding worker has not had this problem for months: its agent loop writes a checkpoint at every step
 * (coding/agent.ts onCheckpoint) and a re-claimed run resumes from it with its whole transcript (resumeFrom). Chat
 * runs live in the web process and never used either.
 *
 * WHAT THIS DOES. A chat run's loops save that same checkpoint, durably (Postgres — it must survive the box), and
 * a run of the SAME unit of work that starts later resumes from it instead of from the top:
 *   - the UNIT is what stays the same across attempts: a background round (task id + round), a Dig-deeper rung
 *     (the escalated message + rung), or an ordinary turn (its user row);
 *   - the LEAD loop's checkpoint is `<unit>|lead`. A resumed lead gets a fresh system prompt, its replayed
 *     transcript and one notice saying where it is (chatResumeNotice) — the agent loop's own resume;
 *   - a research council's COLLEAGUES are loops of their own and by far the expensive part. Each saves
 *     `<unit>|col:<seat>`, and one small record (`<unit>|council`) remembers the dispatch that was in flight:
 *     which seats were out and which had already reported. When the resumed lead dispatches again, a seat that
 *     had reported hands back its report at once and a seat that was still working resumes from its own
 *     checkpoint — nobody researches the same leg twice.
 * Writes are throttled (nothing in a run's first 45 s, then at most one per loop every 30 s, latest wins) so a
 * short turn writes nothing at all; the shutdown ritual flushes whatever is pending (flushAllChatRunCheckpoints).
 * Everything of a unit is deleted when its run finishes; a run that is cut never reaches that line, which is
 * exactly why its checkpoint is still there for the next attempt.
 *
 *   - a colleague's CLONES are loops too, and most of a colleague's time (2026-11-25). A clone saves
 *     `<unit>|col:<seat>:s<step>:<n>` — the step of its parent's loop that spawned it and its place among that
 *     step's spawns — and a record of its sub-task. The parent's saved state is rewound to before the spawn, so
 *     the spawn is issued again at the same place and finds it: a finished clone hands its report back, one that
 *     was mid-work resumes (cloneBegin / cloneDone / cloneReset).
 *
 * What a cut still costs: per loop — lead, colleague, clone — the step that was in flight (one model call and its
 * tool round), plus up to the write interval.
 *
 * Inside ONE process the same state serves a retry (2026-11-25): an attempt whose model failed, or that the lead's
 * wait gave up on, hands its last state to the next attempt (carryOverCheckpoint) instead of starting over.
 *
 * Never throws into a run: a failed save is a missed checkpoint, a failed or unusable load is a normal start.
 * Kill switch CHAT_RUN_CHECKPOINT_DISABLED=1 — no checkpoint is written or read; a cut run starts over, as before.
 */
import { gunzipSync, gzipSync } from 'zlib';
import { createHash } from 'crypto';
import logger from '../../../utils/logger';
import type { RunCheckpoint } from '../coding/run-state';
import { sanitizePgText } from './pg-sanitize';

function safePgSlice(s: string, max: number): string {
  if (max <= 0) return '';
  if (s.length <= max) return sanitizePgText(s);
  let end = max;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return sanitizePgText(s.slice(0, end));
}

const SOURCE = 'run-checkpoint';

export const CHAT_RUN_CHECKPOINT_DISABLED_ENV = 'CHAT_RUN_CHECKPOINT_DISABLED';
/** Context-store namespace kind: [chatId, this] / `<unit>|<loop>`. Chat-scoped (deleted with the chat). */
export const RUN_CHECKPOINT_STORE_KIND = 'run-checkpoint';
/** A run younger than this writes nothing (an ordinary turn is over before it). */
export const CHECKPOINT_FIRST_AFTER_MS_DEFAULT = 45_000;
/** At most one durable write per loop per this long (latest wins). */
export const CHECKPOINT_INTERVAL_MS_DEFAULT = 30_000;
/** A checkpoint older than this is not resumed from (the world it describes is gone). */
export const CHECKPOINT_MAX_AGE_MS = 6 * 60 * 60_000;
/** A compressed checkpoint larger than this is not written (the previous one stays). */
export const CHECKPOINT_MAX_GZ_BYTES = 8 * 1024 * 1024;
/** How much of a colleague's report the dispatch record keeps (the dispatch itself clips reports to 12 000). */
export const COUNCIL_REPORT_KEEP_CHARS = 60_000;

type Env = Record<string, string | undefined>;

export function chatRunCheckpointDisabled(env: Env = process.env): boolean {
  return String(env[CHAT_RUN_CHECKPOINT_DISABLED_ENV] ?? '').trim() === '1';
}

function envMs(env: Env, name: string, fallback: number, min: number): number {
  const n = Number(env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}
export const checkpointFirstAfterMs = (env: Env = process.env): number => envMs(env, 'CHAT_RUN_CHECKPOINT_FIRST_AFTER_MS', CHECKPOINT_FIRST_AFTER_MS_DEFAULT, 0);
export const checkpointIntervalMs = (env: Env = process.env): number => envMs(env, 'CHAT_RUN_CHECKPOINT_INTERVAL_MS', CHECKPOINT_INTERVAL_MS_DEFAULT, 1_000);

/**
 * The unit of work a run belongs to — the same string for every attempt of it, different for anything else.
 * Null = nothing to key on (no persisted row): such a run is not checkpointed.
 */
export function chatRunUnitKey(input: {
  continuation?: { taskId: string; round: number } | null;
  escalation?: { ofMessageId: string; rung: string } | null;
  turnRowId?: string | null;
}): string | null {
  if (input.continuation?.taskId) return `t:${input.continuation.taskId}:r${Math.max(1, Math.floor(Number(input.continuation.round) || 1))}`;
  if (input.escalation?.ofMessageId) return `e:${input.escalation.ofMessageId}:${input.escalation.rung}`;
  return input.turnRowId ? `m:${input.turnRowId}` : null;
}

export const LEAD_LOOP = 'lead';
export const colleagueLoop = (seat: string): string => `col:${seat}`;
/** A clone's own loop: the seat, the step of its PARENT's loop that spawned it, and its place among that step's spawns. */
export const cloneLoop = (seat: string, parentStep: number, ord: number): string => `col:${seat}:s${parentStep}:${ord}`;
const cloneRecordKey = (seat: string, parentStep: number, ord: number): string => `clone:${seat}:s${parentStep}:${ord}`;
const COUNCIL_KEY = 'council';
const storeKey = (unit: string, part: string): string => `${unit}|${part}`;

/** One stored checkpoint: the loop's own checkpoint, compressed, plus what decides whether it may be resumed from. */
export interface StoredCheckpoint {
  v: 1;
  unit: string;
  loop: string;
  /** The model the loop ran on — a different model does not resume from this transcript. */
  model: string;
  at: string;
  step: number;
  phase: string;
  /** Uncompressed JSON length (telemetry). */
  bytes: number;
  /** gzip + base64 of the RunCheckpoint JSON. */
  gz: string;
}

/** One dispatch of the research council that had not been handed back to the lead's saved transcript yet. */
export interface CouncilRecord {
  v: 1;
  /** The lead's loop step the dispatch was issued in. */
  leadStep: number;
  /** True once every seat settled and the result went back to the lead (kept until the lead's next checkpoint lands). */
  completed: boolean;
  /** `mission` (2026-11-25): the brief the seat was given — a resumed seat keeps it (the resumed lead words the
   *  dispatch again, and the seat's saved work answers the brief it had, not the new wording). */
  seats: Record<string, { status: 'running' | 'done'; report?: string; at: string; mission?: string }>;
}

/**
 * One clone a research colleague spawned (2026-11-25). A colleague spends most of its time waiting on its clones —
 * production, one colleague: 39 of 40 minutes — and a clone in flight at a cut was redone from the top, because the
 * parent's saved state is rewound to before the spawn and the model issues it again. This is what that second spawn
 * finds: the sub-task the clone was given and either its report (it had finished) or, under `cloneLoop`, its loop.
 */
export interface CloneRecord {
  v: 1;
  subtask: string;
  status: 'running' | 'done';
  report?: string;
  at: string;
}
/** The stored sub-task is kept whole up to this size (it is the resumed clone's mission). */
export const CLONE_SUBTASK_KEEP_CHARS = 8_000;
/**
 * A spawn issued again at the same place is the same sub-task unless its words say otherwise. The place (parent
 * step + position) is the identity; this is only the guard against a regenerated turn that asked for something
 * else entirely — so it is low: two wordings of one brief share far more, two different legs of one mission can
 * share this much too, and then the clone simply continues the sub-task it was on (its report says which).
 */
export const CLONE_SUBTASK_MIN_OVERLAP = 0.25;
/**
 * The bar for a clone found at ANOTHER place than the spawn that asks (see cloneBegin). There the wording is the
 * only identity, so it must be mostly the same brief: half of the distinct words, where two wordings of one brief
 * share more and a different leg of the same mission usually shares less.
 */
export const CLONE_SUBTASK_ELSEWHERE_MIN_OVERLAP = 0.5;

/** Share of distinct words (3+ letters / digits) two texts have in common — Jaccard, 0..1. Pure. */
export function subtaskOverlap(a: string, b: string): number {
  const words = (t: string): Set<string> => new Set((String(t ?? '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []));
  const A = words(a); const B = words(b);
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common += 1;
  return common / (A.size + B.size - common);
}

export function encodeCheckpoint(cp: RunCheckpoint): { gz: string; bytes: number } {
  const json = JSON.stringify(cp);
  return { gz: gzipSync(Buffer.from(json, 'utf8')).toString('base64'), bytes: json.length };
}

export function decodeCheckpoint(gz: string): RunCheckpoint | null {
  try {
    const cp = JSON.parse(gunzipSync(Buffer.from(gz, 'base64')).toString('utf8')) as RunCheckpoint;
    return cp && cp.version === 1 && Array.isArray(cp.messages) && cp.messages.length ? cp : null;
  } catch { return null; }
}

/** Storage seam (the context store in production; a Map in tests). Every method may throw — callers catch. */
export interface CheckpointIo {
  get: (key: string) => Promise<unknown>;
  put: (key: string, value: Record<string, unknown>) => Promise<void>;
  del: (key: string) => Promise<void>;
  keys: () => Promise<string[]>;
}

export function contextStoreIo(chatId: string): CheckpointIo {
  const ns = [chatId, RUN_CHECKPOINT_STORE_KIND];
  const store = () => import('../../crossmodel/memory/context-store');
  return {
    get: async (key) => (await store()).storeGet<unknown>(ns, key),
    put: async (key, value) => { await (await store()).storePut(ns, key, value); },
    del: async (key) => { await (await store()).storeDelete(ns, key); },
    keys: async () => (await (await store()).storeListNamespace<unknown>(ns, { limit: 200 })).map((r) => r.key),
  };
}

export type ResumeRefusal = 'none' | 'other_unit' | 'other_model' | 'too_old' | 'unreadable';

export interface LoadedCheckpoint {
  checkpoint: RunCheckpoint;
  /** When it was saved. */
  at: string;
  step: number;
  /** The model that wrote it (the loop's own, or the backup model the caller said it also accepts). */
  model: string;
}

export interface CheckpointerOpts {
  chatId: string;
  unit: string;
  io?: CheckpointIo;
  now?: () => number;
  /** When the run started in THIS process (the first-write delay counts from here). */
  runStartedAt?: number;
  env?: Env;
  onEvent?: (e: { event: 'saved' | 'save_failed' | 'skipped_large' | 'resumed' | 'refused' | 'cleared' | 'seat_reused' | 'seat_resumed' | 'clone_reused' | 'clone_resumed' | 'clone_other_subtask'; loop: string; step?: number; bytes?: number; gzBytes?: number; why?: string; ageMs?: number }) => void;
}

interface LoopState {
  model: string;
  pending: RunCheckpoint | null;
  lastWriteAt: number;
  writing: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  lastStep: number;
  forceNext: boolean;
}

const live = new Set<ChatRunCheckpointer>();
/** The process is going down (the shutdown ritual ran): from here nothing stored is deleted — a run that happens
 *  to reach its end in the last seconds may already have been re-queued for the next process. */
let shuttingDown = false;

/**
 * One run's checkpoints: save hooks for its loops, the load for a resume, the council record, the clear at the end.
 * Constructed once per run; a disabled or key-less run gets `null` from `createChatRunCheckpointer` instead.
 */
export class ChatRunCheckpointer {
  readonly chatId: string;
  readonly unit: string;
  private readonly io: CheckpointIo;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly firstAfterMs: number;
  private readonly intervalMs: number;
  private readonly onEvent: NonNullable<CheckpointerOpts['onEvent']>;
  private readonly loops = new Map<string, LoopState>();
  /** The step the lead was resumed at in this process (null = the lead started fresh here). */
  private leadResumedAtStep: number | null = null;
  /** A dispatch has begun in this process — a stored council record no longer describes work this process must pick up. */
  private dispatchBegunHere = false;
  /** Serializes concurrent read-modify-write ops on the shared council record (colleague seats finish in parallel). */
  private councilChain: Promise<unknown> = Promise.resolve();
  /** Serializes concurrent cloneBegin / cloneDone / cloneReset ops so parallel spawns never steal the same saved clone. */
  private cloneChain: Promise<unknown> = Promise.resolve();
  private closed = false;

  private serializeCouncil<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.councilChain.then(fn, fn);
    this.councilChain = next.catch(() => {});
    return next;
  }

  private serializeClone<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.cloneChain.then(fn, fn);
    this.cloneChain = next.catch(() => {});
    return next;
  }

  constructor(opts: CheckpointerOpts) {
    const env = opts.env ?? process.env;
    this.chatId = opts.chatId;
    this.unit = opts.unit;
    this.io = opts.io ?? contextStoreIo(opts.chatId);
    this.now = opts.now ?? Date.now;
    this.startedAt = opts.runStartedAt ?? this.now();
    this.firstAfterMs = checkpointFirstAfterMs(env);
    this.intervalMs = checkpointIntervalMs(env);
    this.onEvent = (e) => { try { opts.onEvent?.(e); } catch { /* telemetry never matters here */ } };
    live.add(this);
  }

  private loop(name: string, model: string): LoopState {
    let s = this.loops.get(name);
    if (!s) { s = { model, pending: null, lastWriteAt: 0, writing: null, timer: null, lastStep: -1, forceNext: false }; this.loops.set(name, s); }
    s.model = model;
    return s;
  }

  /** The agent loop's `onCheckpoint` for one loop of this run. Synchronous, never throws, never blocks the loop. */
  hook(loopName: string, model: string): (cp: RunCheckpoint) => void {
    return (cp: RunCheckpoint) => {
      // After the shutdown ritual's flush nothing newer is taken: the process exits within seconds, and what the
      // flush wrote is the state the next process resumes.
      if (this.closed || shuttingDown) return;
      try {
        const s = this.loop(loopName, model);
        s.pending = cp;
        s.lastStep = cp.step;
        this.schedule(loopName, s);
      } catch { /* a checkpoint must never break the run */ }
    };
  }

  /** The step of this loop's latest checkpoint (written or not). -1 before the first. */
  lastStep(loopName: string): number { return this.loops.get(loopName)?.lastStep ?? -1; }

  private schedule(name: string, s: LoopState): void {
    if (s.writing) return; // the in-flight write re-schedules when it ends
    if (s.forceNext && s.timer) { clearTimeout(s.timer); s.timer = null; } // a forced write does not wait out the throttle
    if (s.timer) return; // the pending timer picks the latest up
    const now = this.now();
    const earliest = s.forceNext ? now : Math.max(this.startedAt + this.firstAfterMs, s.lastWriteAt + this.intervalMs);
    const wait = Math.max(0, earliest - now);
    if (wait === 0) { void this.write(name, s); return; }
    s.timer = setTimeout(() => { s.timer = null; void this.write(name, s); }, wait);
    s.timer.unref?.();
  }

  private async write(name: string, s: LoopState): Promise<void> {
    if (s.writing || !s.pending || this.closed) return;
    const cp = s.pending;
    s.pending = null;
    s.forceNext = false;
    s.writing = (async () => {
      try {
        const { gz, bytes } = encodeCheckpoint(cp);
        if (gz.length > CHECKPOINT_MAX_GZ_BYTES) { this.onEvent({ event: 'skipped_large', loop: name, step: cp.step, bytes, gzBytes: gz.length }); return; }
        const row: StoredCheckpoint = { v: 1, unit: this.unit, loop: name, model: s.model, at: new Date(this.now()).toISOString(), step: cp.step, phase: cp.phase, bytes, gz };
        await this.io.put(storeKey(this.unit, name), row as unknown as Record<string, unknown>);
        s.lastWriteAt = this.now();
        this.onEvent({ event: 'saved', loop: name, step: cp.step, bytes, gzBytes: gz.length });
        // The lead's saved transcript now holds whatever a finished dispatch handed back — its record has done its job.
        if (name === LEAD_LOOP) await this.dropCompletedCouncil();
      } catch (err: any) {
        this.onEvent({ event: 'save_failed', loop: name, step: cp.step, why: String(err?.message ?? err).slice(0, 160) });
      }
    })();
    try { await s.writing; } finally {
      s.writing = null;
      if (s.pending && !this.closed) this.schedule(name, s);
    }
  }

  /** Write ONE loop's pending checkpoint now. Never throws. */
  private async flushLoop(name: string): Promise<void> {
    const s = this.loops.get(name);
    if (!s) return;
    try {
      while (s.timer || s.writing || s.pending) {
        if (s.timer) { clearTimeout(s.timer); s.timer = null; }
        if (s.writing) await s.writing.catch(() => {});
        if (s.pending && !this.closed) await this.write(name, s);
        else break;
      }
    } catch { /* the stored state is at most one interval older */ }
  }

  /** Forget ONE loop: nothing pending is written any more and its stored row is deleted. Never throws. */
  private async dropLoop(name: string): Promise<void> {
    const s = this.loops.get(name);
    if (s) {
      if (s.timer) { clearTimeout(s.timer); s.timer = null; }
      s.pending = null;
      if (s.writing) await s.writing.catch(() => {});
      this.loops.delete(name);
    }
    await this.io.del(storeKey(this.unit, name)).catch(() => {});
  }

  /** Write every pending checkpoint now (the shutdown ritual; a paused round). Never throws. */
  async flush(): Promise<void> {
    await Promise.all([...this.loops.keys()].map((name) => this.flushLoop(name))).catch(() => {});
  }

  /**
   * The checkpoint a loop of this unit may resume from, or null. Refused (and reported) when it belongs to another
   * model, is older than CHECKPOINT_MAX_AGE_MS or cannot be read. The time the run was down is taken out of its
   * deadline clock — a run cut at minute 3 of 8 still has 5 minutes, whenever it comes back.
   */
  async load(loopName: string, model: string, alsoAccept: ReadonlyArray<string> = []): Promise<LoadedCheckpoint | null> {
    let refusal: ResumeRefusal = 'none';
    try {
      const row = await this.io.get(storeKey(this.unit, loopName)) as StoredCheckpoint | null;
      if (!row || row.v !== 1 || typeof row.gz !== 'string') return null;
      const savedAt = new Date(row.at).getTime();
      const ageMs = this.now() - savedAt;
      if (row.unit !== this.unit || row.loop !== loopName) refusal = 'other_unit';
      // `alsoAccept` (2026-11-25): a research seat that had already moved to its configured backup model before the
      // cut saved its loop under the backup's name — the same model continues it. Any other model is refused.
      else if (row.model !== model && !alsoAccept.includes(row.model)) refusal = 'other_model';
      else if (!Number.isFinite(savedAt) || ageMs > CHECKPOINT_MAX_AGE_MS) refusal = 'too_old';
      const cp = refusal === 'none' ? decodeCheckpoint(row.gz) : null;
      if (refusal === 'none' && !cp) refusal = 'unreadable';
      if (refusal !== 'none' || !cp) {
        this.onEvent({ event: 'refused', loop: loopName, why: refusal, step: row.step });
        await this.io.del(storeKey(this.unit, loopName)).catch(() => {});
        return null;
      }
      const checkpoint: RunCheckpoint = { ...cp, deadlineOffsetMs: (cp.deadlineOffsetMs ?? 0) + Math.max(0, ageMs) };
      if (loopName === LEAD_LOOP) this.leadResumedAtStep = cp.step;
      const s = this.loop(loopName, model);
      s.lastStep = cp.step;
      this.onEvent({ event: 'resumed', loop: loopName, step: cp.step, bytes: row.bytes, ageMs });
      return { checkpoint, at: row.at, step: cp.step, model: row.model };
    } catch (err: any) {
      logger.debug(`${SOURCE}: load of ${loopName} for ${this.chatId.slice(0, 8)} failed (the run starts normally): ${err?.message ?? err}`, { source: SOURCE });
      return null;
    }
  }

  // ── The research council ───────────────────────────────────────────────────────────────────────────────────
  private async readCouncil(): Promise<CouncilRecord | null> {
    const rec = await this.io.get(storeKey(this.unit, COUNCIL_KEY)) as CouncilRecord | null;
    return rec && rec.v === 1 && rec.seats && typeof rec.seats === 'object' ? rec : null;
  }

  /** Whether an unfinished council record exists for the resumed lead step (so the lead still needs to collect reports). */
  async hasOpenCouncil(): Promise<boolean> {
    try {
      if (this.leadResumedAtStep === null) return false;
      const stored = await this.readCouncil();
      return !!stored && stored.completed !== true && stored.leadStep >= this.leadResumedAtStep;
    } catch {
      return false;
    }
  }

  /**
   * A dispatch is starting. For each seat: `report` = it had already reported before the process was replaced
   * (hand it back, run nothing); `resume` = it was still working (resume its loop); neither = start it normally.
   * A stored record is picked up only by the FIRST dispatch of a process whose lead resumed at or before the step
   * that dispatch was issued in — any other record describes work already in the lead's transcript and is replaced.
   */
  async councilBegin(seats: Array<{ seat: string; model: string; fallback?: string | null; mission?: string }>): Promise<Record<string, { report?: string; resume?: LoadedCheckpoint | null; mission?: string }>> {
    return this.serializeCouncil(async () => {
      const out: Record<string, { report?: string; resume?: LoadedCheckpoint | null; mission?: string }> = {};
      for (const s of seats) out[s.seat] = {};
      try {
        const first = !this.dispatchBegunHere;
        this.dispatchBegunHere = true;
        const stored = first && this.leadResumedAtStep !== null ? await this.readCouncil() : null;
        const usable = stored && stored.leadStep >= this.leadResumedAtStep! ? stored : null;
        const at = new Date(this.now()).toISOString();
        const rec: CouncilRecord = { v: 1, leadStep: usable ? usable.leadStep : Math.max(0, this.lastStep(LEAD_LOOP)), completed: false, seats: {} };
        for (const { seat, model, fallback, mission } of seats) {
          const prev = usable?.seats?.[seat];
          const brief = typeof mission === 'string' && mission.trim() ? safePgSlice(mission, CLONE_SUBTASK_KEEP_CHARS) : undefined;
          if (prev?.status === 'done' && typeof prev.report === 'string' && prev.report.trim()) {
            out[seat] = { report: prev.report };
            rec.seats[seat] = prev;
            this.onEvent({ event: 'seat_reused', loop: colleagueLoop(seat) });
            continue;
          }
          let kept: string | undefined;
          if (prev?.status === 'running') {
            const resume = await this.load(colleagueLoop(seat), model, fallback && fallback !== model ? [fallback] : []);
            // A seat that resumes keeps the brief it was working to; one that starts over takes the new wording.
            kept = resume && typeof prev.mission === 'string' && prev.mission.trim() ? safePgSlice(prev.mission, CLONE_SUBTASK_KEEP_CHARS) : undefined;
            out[seat] = { resume, ...(kept ? { mission: kept } : {}) };
            if (resume) this.onEvent({ event: 'seat_resumed', loop: colleagueLoop(seat), step: resume.step });
          } else {
            // A seat that starts fresh must never find a checkpoint of an earlier dispatch under its name.
            await this.io.del(storeKey(this.unit, colleagueLoop(seat))).catch(() => {});
          }
          const now = kept ?? brief;
          rec.seats[seat] = { status: 'running', at, ...(now ? { mission: now } : {}) };
        }
        await this.io.put(storeKey(this.unit, COUNCIL_KEY), rec as unknown as Record<string, unknown>);
      } catch (err: any) {
        logger.debug(`${SOURCE}: council record for ${this.chatId.slice(0, 8)} unavailable (colleagues start normally): ${err?.message ?? err}`, { source: SOURCE });
      }
      return out;
    });
  }

  /** A seat reported — its report is kept so a later cut never sends it out again. Never throws. */
  async councilSeatDone(seat: string, report: string): Promise<void> {
    return this.serializeCouncil(async () => {
      // Never after this run let go of its checkpoints (a paused / finished run's dispatch still settling), and never
      // the text a stopped loop returns — that is not a report.
      if (this.closed || !String(report ?? '').trim() || String(report).trim() === '(Stopped.)') return;
      try {
        const rec = await this.readCouncil();
        if (!rec || rec.completed) return;
        rec.seats[seat] = { status: 'done', report: safePgSlice(String(report), COUNCIL_REPORT_KEEP_CHARS), at: new Date(this.now()).toISOString() };
        await this.io.put(storeKey(this.unit, COUNCIL_KEY), rec as unknown as Record<string, unknown>);
        await this.io.del(storeKey(this.unit, colleagueLoop(seat))).catch(() => {});
        await this.cloneReset(seat); // its clones' reports are in its own report now
      } catch { /* the seat would be resumed instead of reused — still not from the top */ }
    });
  }

  // ── A colleague's clones ───────────────────────────────────────────────────────────────────────────────────
  /** Record keys of the clones THIS run has begun or taken over — never offered to another spawn of this run. */
  private readonly clonesBegunHere = new Set<string>();

  /**
   * A clone is being spawned at (parent step, position). What an earlier spawn had left behind for it, if anything:
   * `report` = that clone had finished (hand its report back, run nothing); `resume` = it was mid-work (continue its
   * loop). `subtask` = the sub-task it was given — its mission stays the one its saved work answers; `overlap` = how
   * much of it the new wording shares. Neither = a new clone (and a record of it is written). Never throws.
   *
   * Where it looks. (1) THE SAME PLACE — the parent resumed from before the spawn and issued it again at the same
   * step and position: taken unless the wording says it is another sub-task (CLONE_SUBTASK_MIN_OVERLAP). (2) Only
   * for a parent that itself resumed (`fromStep` = the step it resumed at): ANOTHER PLACE at or after that step —
   * the regenerated turn is not a replay (production, 2026-11-25: a resumed colleague ran a lookup first and issued
   * the spawn one step later, and its clone, ten minutes in, started over). There the wording is the identity, so
   * the bar is higher (CLONE_SUBTASK_ELSEWHERE_MIN_OVERLAP); a clone this run began is never a candidate (two legs
   * of one mission share words), nor is one spawned before `fromStep` (its report is already in the parent's saved
   * transcript). A clone taken from another place moves to the new one.
   */
  async cloneBegin(seat: string, parentStep: number, ord: number, subtask: string, model: string, alsoAccept: ReadonlyArray<string> = [], fromStep?: number): Promise<{ report?: string; resume?: LoadedCheckpoint | null; subtask?: string; overlap?: number }> {
    return this.serializeClone(async () => {
      if (this.closed) return {};
      const hereLoop = cloneLoop(seat, parentStep, ord);
      const hereKey = storeKey(this.unit, cloneRecordKey(seat, parentStep, ord));
      const valid = (r: unknown): r is CloneRecord => !!r && (r as CloneRecord).v === 1 && typeof (r as CloneRecord).subtask === 'string';
      try {
        let pick: { step: number; ord: number; rec: CloneRecord; overlap: number } | null = null;
        const prev = await this.io.get(hereKey);
        if (valid(prev)) {
          const overlap = subtaskOverlap(prev.subtask, subtask);
          if (overlap >= CLONE_SUBTASK_MIN_OVERLAP) pick = { step: parentStep, ord, rec: prev, overlap };
          else this.onEvent({ event: 'clone_other_subtask', loop: hereLoop, why: overlap.toFixed(2) });
        }
        if (!pick && typeof fromStep === 'number' && Number.isFinite(fromStep)) {
          const prefix = storeKey(this.unit, `clone:${seat}:s`);
          for (const k of await this.io.keys()) {
            if (!k.startsWith(prefix) || k === hereKey || this.clonesBegunHere.has(k)) continue;
            const m = /^(\d+):(\d+)$/.exec(k.slice(prefix.length));
            if (!m || Number(m[1]) < fromStep) continue;
            const rec = await this.io.get(k);
            if (!valid(rec)) continue;
            const overlap = subtaskOverlap(rec.subtask, subtask);
            if (overlap >= CLONE_SUBTASK_ELSEWHERE_MIN_OVERLAP && (!pick || overlap > pick.overlap)) pick = { step: Number(m[1]), ord: Number(m[2]), rec, overlap };
          }
        }
        if (pick) {
          const fromLoop = cloneLoop(seat, pick.step, pick.ord);
          const fromKey = storeKey(this.unit, cloneRecordKey(seat, pick.step, pick.ord));
          this.clonesBegunHere.add(fromKey);
          this.clonesBegunHere.add(hereKey);
          const moved = fromKey !== hereKey;
          const from = moved ? fromLoop : undefined;
          if (pick.rec.status === 'done' && typeof pick.rec.report === 'string' && pick.rec.report.trim()) {
            if (moved) {
              await this.dropLoop(hereLoop);
              await this.io.put(hereKey, pick.rec as unknown as Record<string, unknown>);
              await this.io.del(fromKey).catch(() => {});
            }
            this.onEvent({ event: 'clone_reused', loop: hereLoop, ...(from ? { why: `from ${from}` } : {}) });
            return { report: pick.rec.report, subtask: pick.rec.subtask, overlap: pick.overlap };
          }
          if (pick.rec.status === 'running') {
            await this.flushLoop(fromLoop); // an attempt of THIS process that was given up on may still hold its last state
            if (moved) {
              // Its saved loop moves first, so a cut right now still finds the clone — under its new place.
              const row = await this.io.get(storeKey(this.unit, fromLoop)) as StoredCheckpoint | null;
              await this.dropLoop(hereLoop);
              if (row && row.v === 1) await this.io.put(storeKey(this.unit, hereLoop), { ...row, loop: hereLoop } as unknown as Record<string, unknown>);
            }
            const resume = await this.load(hereLoop, model, alsoAccept);
            if (moved) {
              await this.dropLoop(fromLoop);
              await this.io.del(fromKey).catch(() => {});
            }
            if (resume) {
              if (moved) await this.io.put(hereKey, pick.rec as unknown as Record<string, unknown>);
              this.onEvent({ event: 'clone_resumed', loop: hereLoop, step: resume.step, ...(from ? { why: `from ${from}` } : {}) });
              return { resume, subtask: pick.rec.subtask, overlap: pick.overlap };
            }
          }
        }
        await this.dropLoop(hereLoop); // nothing usable was left under this name — the new clone starts clean
        await this.io.put(hereKey, { v: 1, subtask: safePgSlice(String(subtask ?? ''), CLONE_SUBTASK_KEEP_CHARS), status: 'running', at: new Date(this.now()).toISOString() } satisfies CloneRecord as unknown as Record<string, unknown>);
        this.clonesBegunHere.add(hereKey);
      } catch (err: any) {
        logger.debug(`${SOURCE}: clone record ${hereLoop} for ${this.chatId.slice(0, 8)} unavailable (the clone starts normally): ${err?.message ?? err}`, { source: SOURCE });
      }
      return {};
    });
  }

  /** A clone reported — kept so a cut before its parent's next save never sends it out again. Never throws. */
  async cloneDone(seat: string, parentStep: number, ord: number, subtask: string, report: string): Promise<void> {
    return this.serializeClone(async () => {
      if (this.closed || !String(report ?? '').trim() || String(report).trim() === '(Stopped.)') return;
      try {
        await this.dropLoop(cloneLoop(seat, parentStep, ord));
        await this.io.put(storeKey(this.unit, cloneRecordKey(seat, parentStep, ord)), {
          v: 1, subtask: safePgSlice(String(subtask ?? ''), CLONE_SUBTASK_KEEP_CHARS), status: 'done', report: safePgSlice(String(report), COUNCIL_REPORT_KEEP_CHARS), at: new Date(this.now()).toISOString(),
        } satisfies CloneRecord as unknown as Record<string, unknown>);
      } catch { /* the clone would be resumed or re-run instead of reused */ }
    });
  }

  /** A seat starts its mission from the top (or has reported): nothing its earlier clones left may be found. Never throws. */
  async cloneReset(seat: string): Promise<void> {
    return this.serializeClone(async () => {
      if (this.closed) return;
      try {
        const loopPrefix = `${colleagueLoop(seat)}:`;
        for (const name of [...this.loops.keys()]) if (name.startsWith(loopPrefix)) await this.dropLoop(name);
        const clonePrefix = storeKey(this.unit, `clone:${seat}:`);
        const prefixes = [storeKey(this.unit, loopPrefix), clonePrefix];
        for (const k of [...this.clonesBegunHere]) if (k.startsWith(clonePrefix)) this.clonesBegunHere.delete(k);
        for (const k of await this.io.keys()) if (prefixes.some((p) => k.startsWith(p))) await this.io.del(k).catch(() => {});
      } catch { /* a stale record is only ever matched at the same step and position, with a similar sub-task */ }
    });
  }

  /**
   * The dispatch handed its reports back to the lead. The record is kept (marked completed) until the lead's next
   * checkpoint — which is written at once — holds them; a cut in between would otherwise send everyone out again.
   */
  async councilClose(): Promise<void> {
    return this.serializeCouncil(async () => {
      if (this.closed) return;
      try {
        const rec = await this.readCouncil();
        if (rec) await this.io.put(storeKey(this.unit, COUNCIL_KEY), { ...rec, completed: true } as unknown as Record<string, unknown>);
        const lead = this.loops.get(LEAD_LOOP);
        if (lead) lead.forceNext = true;
      } catch { /* worst case the record is replaced by the next dispatch */ }
    });
  }

  private async dropCompletedCouncil(): Promise<void> {
    return this.serializeCouncil(async () => {
      try {
        const rec = await this.readCouncil();
        if (!rec?.completed) return;
        await this.io.del(storeKey(this.unit, COUNCIL_KEY));
        for (const seat of Object.keys(rec.seats)) await this.io.del(storeKey(this.unit, colleagueLoop(seat))).catch(() => {});
      } catch { /* a stale completed record is ignored by councilBegin (leadStep) */ }
    });
  }

  /** Stop writing and forget this run WITHOUT deleting what is stored (the run was paused and will be resumed). */
  async detach(): Promise<void> {
    await this.flush();
    this.closed = true;
    for (const s of this.loops.values()) {
      if (s.timer) { clearTimeout(s.timer); s.timer = null; }
      s.pending = null;
    }
    live.delete(this);
  }

  /** The run finished (or was stopped for good): delete everything stored for its unit. Never throws. */
  async clear(): Promise<void> {
    if (shuttingDown) { await this.detach(); return; }
    this.closed = true;
    live.delete(this);
    for (const s of this.loops.values()) { if (s.timer) { clearTimeout(s.timer); s.timer = null; } s.pending = null; }
    try {
      for (const s of this.loops.values()) if (s.writing) await s.writing.catch(() => {});
      const prefix = `${this.unit}|`;
      const keys = (await this.io.keys()).filter((k) => k.startsWith(prefix));
      for (const k of keys) await this.io.del(k).catch(() => {});
      if (keys.length) this.onEvent({ event: 'cleared', loop: LEAD_LOOP });
    } catch { /* an orphaned checkpoint ages out (CHECKPOINT_MAX_AGE_MS) and dies with the chat */ }
  }
}

/** A checkpointer for this run, or null when the switch is set or the run has nothing to key on. */
export function createChatRunCheckpointer(opts: Omit<CheckpointerOpts, 'unit'> & { unit: string | null }): ChatRunCheckpointer | null {
  if (!opts.unit || !opts.chatId || chatRunCheckpointDisabled(opts.env ?? process.env)) return null;
  return new ChatRunCheckpointer({ ...opts, unit: opts.unit });
}

/**
 * Write every pending checkpoint of every live run of this process — the shutdown ritual's first act, so a run
 * cut by a deploy resumes from the step it was on, not from up to an interval earlier. Bounded; never throws.
 */
export async function flushAllChatRunCheckpoints(budgetMs = 3_000): Promise<number> {
  shuttingDown = true;
  const runs = [...live];
  if (!runs.length) return 0;
  await Promise.race([
    Promise.all(runs.map((r) => r.flush())).catch(() => {}),
    new Promise<void>((r) => { const t = setTimeout(r, budgetMs); t.unref?.(); }),
  ]);
  return runs.length;
}

/** A run of this chat threw before its own finalize: delete what its checkpointers stored (a failed run is not resumed). */
export async function clearLiveChatRunCheckpoints(chatId: string): Promise<void> {
  await Promise.all([...live].filter((r) => r.chatId === chatId).map((r) => r.clear())).catch(() => {});
}

export function __liveCheckpointersForTests(): number { return live.size; }
export function __resetCheckpointersForTests(): void { live.clear(); shuttingDown = false; }

// ── What a resumed loop is told ──────────────────────────────────────────────────────────────────────────────
const short = (s: string, n: number): string => (s.length > n ? `${safePgSlice(s, n)}…` : sanitizePgText(s));

// ── What a resumed loop had already used (2026-11-25) ──────────────────────────────────────────────────────────
// First research run cut by a deploy on production: the colleague that resumed had spawned two clones before the
// cut and then spawned THREE more — its clone allowance is a counter of the run that died, so the resumed run
// started it at zero. A saved transcript says what was used: a call that has a tool result was made.

/** The calls of one tool that COMPLETED in a transcript (a tool result exists for the call). Pure. */
export function completedToolCalls(messages: unknown, tool: string): Array<{ id: string; result: string }> {
  const msgs = Array.isArray(messages) ? (messages as any[]) : [];
  const results = new Map<string, string>();
  for (const m of msgs) {
    if (m?.role === 'tool' && typeof m.tool_call_id === 'string') results.set(m.tool_call_id, typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''));
  }
  const out: Array<{ id: string; result: string }> = [];
  for (const m of msgs) {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const c of m.tool_calls) {
      const id = c?.id;
      if (c?.function?.name === tool && typeof id === 'string' && results.has(id)) out.push({ id, result: results.get(id)! });
    }
  }
  return out;
}

const startsWithAny = (text: string, prefixes: ReadonlyArray<string>): boolean => prefixes.some((p) => text.trimStart().startsWith(p));

/**
 * How many clones a resumed colleague had already spawned: its completed `spawn_self` calls, minus the ones the
 * tool refused (`refusals` = the prefixes of the tool's own refusal answers). `messages` = the transcript the
 * resumed loop STARTS from (a dispatch-phase checkpoint already rewound to its step top). Pure.
 */
export function priorCloneCount(messages: unknown, refusals: ReadonlyArray<string>): number {
  return completedToolCalls(messages, 'spawn_self').filter((c) => !startsWithAny(c.result, refusals)).length;
}

/**
 * The dispatch rounds a resumed lead had already completed and how many of their reports were real research.
 * A round whose result can no longer be read section by section (cleared from a long transcript) counts one real
 * report — a resumed run must never be labelled "the council returned nothing" for work it can no longer see. Pure.
 */
export function priorDispatches(messages: unknown, refusals: ReadonlyArray<string>, isRealReport: (text: string) => boolean): { rounds: number; realReports: number } {
  let rounds = 0; let realReports = 0;
  for (const c of [...completedToolCalls(messages, 'collect_research_reports'), ...completedToolCalls(messages, 'dispatch_colleagues')]) {
    if (startsWithAny(c.result, refusals)) continue;
    rounds += 1;
    const sections = c.result.split(/^=== REPORT: [^\n]*===[ \t]*$/m).slice(1);
    realReports += sections.length ? sections.filter((t) => isRealReport(t)).length : 1;
  }
  return { rounds, realReports };
}


// ── What an attempt that failed hands the next one (2026-11-25) ────────────────────────────────────────────────
// Production, second research run: a colleague's model failed 21 minutes into its mission and the seat's backup
// model was given the mission FROM THE TOP — every lookup and both clones were paid for twice. The loop had been
// handing its state to the checkpoint hook all along; the next attempt takes that state over.

/**
 * The last state an attempt reported, as the state the NEXT attempt at the same work starts from — or null when
 * there is nothing worth continuing (no completed tool round: starting over costs the same). `startTranscript` =
 * the transcript the next attempt would start from (a dispatch-phase checkpoint already rewound to its step top).
 * The failure counters are cleared — the next attempt, often another model, gets its own retries — and the clock
 * restarts: the next attempt is bounded by what its caller has left, not by the time the failed one took. Pure.
 */
export function carryOverCheckpoint(cp: RunCheckpoint | null | undefined, model: string, startTranscript: unknown, now: number = Date.now()): LoadedCheckpoint | null {
  if (!cp || cp.version !== 1 || !Array.isArray(cp.messages) || !cp.messages.length) return null;
  if (!Array.isArray(startTranscript) || !startTranscript.some((m: any) => m?.role === 'tool')) return null;
  return {
    checkpoint: {
      ...cp,
      modelErrored: false, modelErrorRecoveries: 0, transientRecoveries: 0, repetitionRetries: 0, leakRetries: 0,
      deadlineOffsetMs: Math.max(0, now - (Number.isFinite(cp.runStartedAt) ? cp.runStartedAt : now)),
    },
    at: new Date(now).toISOString(), step: cp.step, model,
  };
}

/** A short, stable fingerprint of a text (telemetry / matching) — never the text itself. */
export function textFingerprint(text: string): string {
  return createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 12);
}

export interface ResumeNoticeInput {
  /** 'lead' = the run itself; 'colleague' = one seat of a research council. */
  who: 'lead' | 'colleague';
  /** Mutating calls of this run that have a receipt (already executed) — never to be repeated. */
  alreadyExecuted?: string[];
  /** Human messages that arrived in this chat while the run was down (same-chat background rounds). */
  newMessages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /**
   * Why the work is being continued. Default 'restart' (the process was replaced). 'attempt_failed' = the previous
   * ATTEMPT at this work stopped partway (its model failed, or it stopped making progress) and this one takes its
   * saved work over in the same process — nothing was restarted, so the notice must not say so.
   */
  cause?: 'restart' | 'attempt_failed';
}

/**
 * The one message a resumed loop gets after its replayed transcript. It replaces the original ask (which is
 * already in the transcript) — pure. No ids, no dates, nothing that widens authority.
 */
export function chatResumeNotice(input: ResumeNoticeInput): string {
  const lines: string[] = input.cause === 'attempt_failed'
    ? [
      '[HARNESS NOTICE — not typed by the user] The previous attempt at this work stopped partway through on a technical failure, and you are continuing it from its saved state. Everything above this notice already happened: completed steps are done — do not redo them.',
      'Tool results above are from that attempt. Use what they say; re-read something only when the answer depends on its state right now.',
    ]
    : [
      '[HARNESS NOTICE — not typed by the user] The process running this work was restarted, and the work is resuming from its saved state. Everything above this notice already happened: completed steps are done — do not redo them.',
      'Tool results above are from before the restart. Use what they say; re-read something only when the answer depends on its state right now.',
    ];
  if (input.alreadyExecuted?.length) {
    lines.push(`ALREADY EXECUTED before the restart (each has a receipt) — never repeat these: ${input.alreadyExecuted.slice(0, 12).map((s) => short(s, 160)).join('; ')}.`);
  }
  if (input.newMessages?.length) {
    lines.push('NEW IN THIS CHAT while this work was paused — the user\'s newest message governs: change or drop the rest of the work to match it, and say so in one line.');
    for (const m of input.newMessages.slice(-6)) lines.push(`${m.role === 'user' ? 'User' : 'Reply'}: ${short(String(m.content ?? '').replace(/\s+/g, ' ').trim(), 1_200)}`);
  }
  lines.push(input.who === 'colleague'
    ? 'Continue your mission from where you stopped and finish with your written report.'
    : 'Continue from where you stopped and finish the work — nobody is waiting on this turn to answer a question.');
  return lines.join('\n\n');
}
