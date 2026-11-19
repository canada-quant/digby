/**
 * The export transport (roadmap SEC-6): a BOUNDED batch queue and a
 * dependency-free JSON POST with a hard deadline.
 *
 * Contract (both exporters, every signal):
 *   - push() never blocks and never throws: when the queue is full the OLDEST
 *     item is dropped and counted (telemetry is lossy by design — a down
 *     collector must become dropped telemetry, never a memory leak or a slow
 *     request);
 *   - a flush runs on an unref'd interval or as soon as a full batch is
 *     queued, one POST in flight at a time;
 *   - a failed POST drops its batch (counted) and reports a SHORT error label
 *     (HTTP status / errno / "timeout") — never a response body or a URL;
 *   - drain(maxMs) is the graceful-shutdown flush: bounded, never rejects.
 *
 * The POST goes through node's http/https request functions, so under
 * MODEL_PROFILE=sovereign the process-wide egress guard (config/model-profile)
 * sees it like every other request.
 */
import http from 'http';
import https from 'https';

export interface QueueStats {
  queued: number;
  /** Items lost: queue overflow plus items of failed batches. */
  dropped: number;
  exported: number;
  lastOkAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
}

export interface BatcherOptions<T> {
  maxQueue: number;
  maxBatch: number;
  intervalMs: number;
  send: (batch: T[]) => Promise<void>;
  /** Called with a short label after a failed batch (rate limiting is the caller's). */
  onError?: (label: string) => void;
}

/** A short, secret-free label for an export failure. */
export function errorLabel(err: unknown): string {
  const e = err as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (e && typeof e.status === 'number') return `HTTP ${e.status}`;
  if (e && typeof e.code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(e.code)) return e.code;
  if (e && typeof e.message === 'string' && /timeout/i.test(e.message)) return 'timeout';
  return 'error';
}

export class BoundedBatcher<T> {
  private queue: T[] = [];
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;
  private kickScheduled = false;
  private stats: QueueStats = { queued: 0, dropped: 0, exported: 0, lastOkAt: null, lastErrorAt: null, lastError: null };

  constructor(private readonly opts: BatcherOptions<T>) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.flushOnce(); }, this.opts.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  push(item: T): void {
    try {
      if (this.queue.length >= this.opts.maxQueue) {
        this.queue.shift();
        this.stats.dropped += 1;
      }
      this.queue.push(item);
      if (this.queue.length >= this.opts.maxBatch && !this.kickScheduled) {
        this.kickScheduled = true;
        setImmediate(() => { this.kickScheduled = false; void this.flushOnce(); });
      }
    } catch { /* never throws */ }
  }

  get depth(): number {
    return this.queue.length;
  }

  snapshot(): QueueStats {
    return { ...this.stats, queued: this.queue.length };
  }

  /** Send at most one batch. Concurrent callers share the in-flight POST. Never rejects. */
  flushOnce(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (!this.queue.length) return Promise.resolve();
    const batch = this.queue.splice(0, this.opts.maxBatch);
    const run = (async () => {
      try {
        await this.opts.send(batch);
        this.stats.exported += batch.length;
        this.stats.lastOkAt = Date.now();
      } catch (err) {
        const label = errorLabel(err);
        this.stats.dropped += batch.length;
        this.stats.lastErrorAt = Date.now();
        this.stats.lastError = label;
        try { this.opts.onError?.(label); } catch { /* a broken sink never surfaces */ }
      }
    })();
    this.inflight = run.finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** Flush everything queued (and wait for the in-flight POST), bounded by maxMs. Never rejects. */
  async drain(maxMs: number): Promise<{ remaining: number; timedOut: boolean }> {
    const deadline = Date.now() + Math.max(0, maxMs);
    let timedOut = false;
    try {
      while ((this.queue.length || this.inflight) && Date.now() < deadline) {
        const left = deadline - Date.now();
        let t: NodeJS.Timeout | undefined;
        const res = await Promise.race([
          (this.inflight ?? this.flushOnce()).then(() => 'done' as const),
          new Promise<'deadline'>((r) => { t = setTimeout(() => r('deadline'), left); t.unref?.(); }),
        ]);
        if (t) clearTimeout(t);
        if (res === 'deadline') { timedOut = true; break; }
      }
      if (this.queue.length || this.inflight) timedOut = true;
    } catch { /* never rejects */ }
    return { remaining: this.queue.length, timedOut };
  }
}

export class ExportHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
    this.name = 'ExportHttpError';
  }
}

/**
 * POST a JSON body; resolves on 2xx, rejects otherwise. `timeoutMs` is a HARD
 * deadline for the whole exchange (connect + upload + response), not an idle
 * timer, so a slow-drip collector cannot hold an export open. The response
 * body is read and discarded (bounded) so the socket can be reused.
 */
export function postJson(url: string, body: unknown, headers: Record<string, string>, timeoutMs: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let settled = false;
    const done = (err: Error | null, status?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (err) reject(err); else resolve(status as number);
    };
    let req: http.ClientRequest | undefined;
    const deadline = setTimeout(() => {
      const err = new Error('export timeout');
      try { req?.destroy(err); } catch { /* already gone */ }
      done(err);
    }, Math.max(1, timeoutMs));
    deadline.unref?.();
    try {
      const target = new URL(url);
      const payload = Buffer.from(JSON.stringify(body));
      const mod = target.protocol === 'https:' ? https : http;
      req = mod.request(target, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'content-length': String(payload.length) },
      }, (res) => {
        let seen = 0;
        res.on('data', (c: Buffer) => { seen += c.length; if (seen > 64 * 1024) res.destroy(); });
        res.on('error', () => { /* status already known */ });
        res.on('close', () => {
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) done(null, status);
          else done(new ExportHttpError(status));
        });
        res.resume();
      });
      req.on('error', (err) => done(err));
      req.end(payload);
    } catch (err) {
      // The sovereign egress guard throws synchronously from http.request.
      done(err as Error);
    }
  });
}
