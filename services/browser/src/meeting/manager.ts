/**
 * SUP-4 — the meeting sessions this browser service is running.
 *
 * One session per `meeting:<id>` key (start is idempotent: a second start for
 * a live key answers the existing session). Each runs in its OWN browser
 * context, created PINNED (never LRU-evicted, never idle-reaped while the
 * meeting runs) and EPHEMERAL (a guest has no login worth keeping: its storage
 * state is never written to disk and any file is removed at close). At most
 * `maxMeetings` run at once (BROWSER_MEETINGS_MAX). An ended session is kept
 * for `retainEndedMs` so the backend can collect its final events, then
 * dropped.
 */

import type { BrowserContextManager, PlaywrightContext } from '../core';
import { MEETING_ADAPTERS } from './adapters';
import { MeetingSession, type MeetingEndReason, type MeetingPage, type MeetingStartOptions, type MeetingTimings } from './session';
import { parseMeetingUrl, type RemoteMeetingPlatform } from './shared';

export const MEETING_KEY_PREFIX = 'meeting:';

export interface MeetingManagerConfig {
  maxMeetings: number;
  retainEndedMs: number;
  timings?: Partial<MeetingTimings>;
  log?: (msg: string) => void;
}

export type StartResult =
  | { ok: true; state: string; existing: boolean }
  | { ok: false; status: number; error: string };

export class MeetingManager {
  private readonly sessions = new Map<string, MeetingSession>();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(private readonly ctx: BrowserContextManager, private readonly cfg: MeetingManagerConfig) {}

  private activeCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.active) n += 1;
    return n;
  }

  start(input: Partial<MeetingStartOptions> & { sessionId: string }): StartResult {
    const key = input.sessionId;
    if (!key.startsWith(MEETING_KEY_PREFIX)) return { ok: false, status: 400, error: `sessionId must start with ${MEETING_KEY_PREFIX}` };
    const existing = this.sessions.get(key);
    if (existing?.active) return { ok: true, state: existing.state, existing: true };
    const platform = input.platform as RemoteMeetingPlatform;
    if (!MEETING_ADAPTERS[platform]) return { ok: false, status: 400, error: 'platform must be meet, zoom or teams' };
    const parsed = parseMeetingUrl(String(input.url ?? ''));
    if (!parsed || parsed.platform !== platform) return { ok: false, status: 400, error: 'url is not a join link for that platform' };
    if (this.activeCount() >= this.cfg.maxMeetings) {
      return { ok: false, status: 503, error: `browser service is in ${this.cfg.maxMeetings} meeting(s) already — retry later` };
    }
    const session = new MeetingSession(
      { ...input, sessionId: key, platform, url: parsed.url, botName: String(input.botName ?? '') } as MeetingStartOptions,
      {
        openPage: (initScript) => this.openPage(key, initScript),
        close: () => this.close(key),
        log: this.cfg.log,
      },
      this.cfg.timings,
    );
    this.sessions.set(key, session);
    void session.start();
    this.ensureSweeper();
    return { ok: true, state: session.state, existing: false };
  }

  private async openPage(key: string, initScript: string | null): Promise<MeetingPage> {
    this.ctx.pin(key);
    this.ctx.setEphemeral(key);
    const live = await this.ctx.ensureContext(key);
    const context = live.context as PlaywrightContext & { addInitScript?: (script: string) => Promise<void> };
    if (initScript && typeof context.addInitScript === 'function') await context.addInitScript(initScript);
    return (await this.ctx.pageFor(key)) as unknown as MeetingPage;
  }

  private async close(key: string): Promise<void> {
    this.ctx.unpin(key);
    await this.ctx.closeContext(key);
  }

  get(key: string): MeetingSession | undefined {
    return this.sessions.get(key);
  }

  leave(key: string, reason: MeetingEndReason = 'requested', message: string | null = null): boolean {
    const s = this.sessions.get(key);
    if (!s) return false;
    s.requestLeave(reason, message);
    return true;
  }

  private ensureSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), Math.min(60_000, Math.max(1_000, this.cfg.retainEndedMs)));
    this.sweeper.unref?.();
  }

  /** Drop sessions that ended more than `retainEndedMs` ago. */
  sweep(now = Date.now()): void {
    for (const [key, s] of this.sessions) {
      if (!s.active && s.endedAt !== null && now - s.endedAt > this.cfg.retainEndedMs) this.sessions.delete(key);
    }
  }

  stats(): { meetings: number } {
    return { meetings: this.activeCount() };
  }

  async closeAll(): Promise<void> {
    if (this.sweeper) { clearInterval(this.sweeper); this.sweeper = null; }
    await Promise.all([...this.sessions.values()].map((s) => s.abort().catch(() => undefined)));
    this.sessions.clear();
  }
}
