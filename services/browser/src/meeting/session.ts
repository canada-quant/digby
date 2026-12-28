/**
 * SUP-4 — one meeting session: the driver that joins a meeting as a guest,
 * stays in it, reads it, and leaves.
 *
 * STATES  starting → navigating → prejoin → lobby → joined → leaving → ended
 *
 *   prejoin   accept a launcher's "continue in the browser", dismiss the
 *             no-mic/no-camera prompt, type the guest name, switch the mic and
 *             camera OFF (only clicked while on), press join.
 *   lobby     wait to be admitted, at most `lobbyTimeoutMs` (lobby_timeout).
 *   joined    turn the platform's live captions on and open the chat; post the
 *             announcement; then once a tick: read the captions (the
 *             CaptionMerger turns them into finished lines), read the chat
 *             (ChatDeduper), read the participant count, and watch for the end.
 *
 * ENDINGS (the `ended` event's reason): ended (the meeting is over / the call
 * controls disappeared), removed, alone (nobody else for `aloneTimeoutMs`, or
 * nobody ever for `emptyTimeoutMs`), leave_command ("Digby leave" typed in the
 * chat or spoken in the captions — handled HERE, with no round trip to the
 * backend), requested (the backend asked), lobby_timeout, denied,
 * sign_in_required, join_failed, max_duration, error.
 *
 * Page access is serialised through one lock (a tick, a chat post and a leave
 * never interleave their clicks). Clicks and typing are real mouse / keyboard
 * input at the element `locate` found; page scripts only read.
 *
 * EVENTS are buffered with a sequence number; the backend polls them
 * (`snapshot(after)`), and what it has acknowledged is dropped. Transcript
 * text lives here only until it is polled.
 */

import { MEETING_ADAPTERS, type MeetingAdapter, type SelectorSet } from './adapters';
import {
  AUDIO_CAPTURE_INIT, AUDIO_DRAIN_SCRIPT, AUDIO_STATUS_SCRIPT, AUDIO_STOP_SCRIPT, audioStartScript, captionsScript, chatScript, clickScript,
  focusScript, locateScript, pickSetScript, probeScript, setValueScript, type LocateResult, type ProbeResult, type ScrapedEntry,
} from './page-scripts';
import { CaptionMerger, ChatDeduper, isLeaveCommand, isSelfSpeaker, type RemoteMeetingPlatform } from './shared';

export type MeetingSessionState = 'starting' | 'navigating' | 'prejoin' | 'lobby' | 'joined' | 'leaving' | 'ended';

export type MeetingEndReason =
  | 'ended' | 'removed' | 'alone' | 'leave_command' | 'requested' | 'lobby_timeout' | 'denied'
  | 'sign_in_required' | 'join_failed' | 'max_duration' | 'error';

export type MeetingEventBody =
  | { type: 'state'; state: Exclude<MeetingSessionState, 'starting' | 'ended'> }
  | { type: 'ended'; reason: MeetingEndReason; detail?: string }
  | { type: 'caption'; speaker: string; text: string; startedAt: number; endedAt: number }
  | { type: 'chat'; sender: string; text: string; self: boolean }
  | { type: 'participants'; count: number | null; names: string[] }
  | { type: 'audio'; mime: string; dataBase64: string; durationMs: number; startedAt: number }
  | { type: 'notice'; code: string; detail?: string };

export type MeetingEvent = MeetingEventBody & { seq: number; at: number };

/** The page surface the driver needs (real Playwright pages have all of it). */
export interface MeetingPage {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: string): Promise<T>;
  url(): string;
  mouse?: { click(x: number, y: number, opts?: Record<string, unknown>): Promise<void> };
  keyboard?: { press(key: string): Promise<void>; insertText(text: string): Promise<void> };
}

export interface MeetingStartOptions {
  sessionId: string;
  platform: RemoteMeetingPlatform;
  /** The normalised join link (shared.ts parseMeetingUrl). */
  url: string;
  botName: string;
  /** Posted in the meeting chat once joined; null/empty = no announcement. */
  announce?: string | null;
  wakeWords?: string[];
  lobbyTimeoutMs?: number;
  aloneTimeoutMs?: number;
  emptyTimeoutMs?: number;
  maxDurationMs?: number;
  captions?: boolean;
  audioFallback?: boolean;
  audioSegmentMs?: number;
}

export interface MeetingTimings {
  tickMs: number;
  prejoinTimeoutMs: number;
  captionAttempts: number;
  chatAttempts: number;
  captionStableMs: number;
  missedAdmittedTicks: number;
}

export const DEFAULT_TIMINGS: MeetingTimings = {
  tickMs: 1000,
  prejoinTimeoutMs: 90_000,
  captionAttempts: 12,
  chatAttempts: 8,
  captionStableMs: 2500,
  missedAdmittedTicks: 4,
};

export const MEETING_LIMITS = {
  lobbyTimeoutMs: { def: 10 * 60_000, min: 1_000, max: 30 * 60_000 },
  aloneTimeoutMs: { def: 2 * 60_000, min: 1_000, max: 30 * 60_000 },
  emptyTimeoutMs: { def: 10 * 60_000, min: 1_000, max: 60 * 60_000 },
  maxDurationMs: { def: 4 * 60 * 60_000, min: 5_000, max: 8 * 60 * 60_000 },
  chatMaxChars: 1500,
  bufferMax: 3000,
  audioBufferMax: 20,
} as const;

const clampMs = (v: unknown, b: { def: number; min: number; max: number }) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return b.def;
  return Math.max(b.min, Math.min(b.max, Math.floor(n)));
};

export interface SessionDeps {
  /** Open the page (the context is created pinned + ephemeral; `initScript` runs before any page script). */
  openPage(initScript: string | null): Promise<MeetingPage>;
  /** Close the context (called once, at the end). */
  close(): Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

export class MeetingSession {
  state: MeetingSessionState = 'starting';
  endReason: MeetingEndReason | null = null;
  endedAt: number | null = null;
  selectorVersion: string | null = null;

  private readonly adapter: MeetingAdapter;
  private readonly opts: Required<Omit<MeetingStartOptions, 'announce'>> & { announce: string | null };
  private readonly t: MeetingTimings;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private page: MeetingPage | null = null;
  private set: SelectorSet;
  private events: MeetingEvent[] = [];
  private seq = 0;
  private lock: Promise<unknown> = Promise.resolve();
  private readonly merger: CaptionMerger;
  private readonly chats = new ChatDeduper();
  private readonly posted: string[] = [];
  private leaveRequest: { reason: MeetingEndReason; message: string | null; detail?: string } | null = null;
  private lastCount: number | null | undefined = undefined;
  private readonly names = new Set<string>();
  private audioRunning = false;
  private closed = false;
  private runPromise: Promise<void> | null = null;

  constructor(opts: MeetingStartOptions, private readonly deps: SessionDeps, timings: Partial<MeetingTimings> = {}) {
    this.adapter = MEETING_ADAPTERS[opts.platform];
    if (!this.adapter) throw new Error(`unsupported platform: ${opts.platform}`);
    this.set = this.adapter.selectorSets[0];
    this.t = { ...DEFAULT_TIMINGS, ...timings };
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.opts = {
      sessionId: opts.sessionId,
      platform: opts.platform,
      url: opts.url,
      botName: String(opts.botName || 'Digby (notes)').slice(0, 64),
      announce: opts.announce ? String(opts.announce).slice(0, MEETING_LIMITS.chatMaxChars) : null,
      wakeWords: (opts.wakeWords?.length ? opts.wakeWords : ['digby']).slice(0, 5).map((w) => String(w).slice(0, 40)),
      lobbyTimeoutMs: clampMs(opts.lobbyTimeoutMs, MEETING_LIMITS.lobbyTimeoutMs),
      aloneTimeoutMs: clampMs(opts.aloneTimeoutMs, MEETING_LIMITS.aloneTimeoutMs),
      emptyTimeoutMs: clampMs(opts.emptyTimeoutMs, MEETING_LIMITS.emptyTimeoutMs),
      maxDurationMs: clampMs(opts.maxDurationMs, MEETING_LIMITS.maxDurationMs),
      captions: opts.captions !== false,
      audioFallback: opts.audioFallback === true,
      audioSegmentMs: Math.max(3000, Math.min(60_000, Number(opts.audioSegmentMs) || 15_000)),
    };
    this.merger = new CaptionMerger({ stableMs: this.t.captionStableMs });
  }

  get sessionId(): string { return this.opts.sessionId; }
  get platform(): RemoteMeetingPlatform { return this.opts.platform; }
  get active(): boolean { return this.state !== 'ended'; }

  // ── events ────────────────────────────────────────────────────────────────

  private emit(body: MeetingEventBody): void {
    this.seq += 1;
    this.events.push({ ...body, seq: this.seq, at: this.now() } as MeetingEvent);
    // Bounded: audio is the heavy kind — keep only the newest undelivered segments.
    const audio = this.events.filter((e) => e.type === 'audio');
    if (audio.length > MEETING_LIMITS.audioBufferMax) {
      const drop = new Set<MeetingEvent>(audio.slice(0, audio.length - MEETING_LIMITS.audioBufferMax));
      this.events = this.events.filter((e) => !drop.has(e));
    }
    if (this.events.length > MEETING_LIMITS.bufferMax) this.events.splice(0, this.events.length - MEETING_LIMITS.bufferMax);
  }

  private setState(state: Exclude<MeetingSessionState, 'starting' | 'ended'>): void {
    if (this.state === state) return;
    this.state = state;
    this.emit({ type: 'state', state });
  }

  /** Events after `after` (the caller has everything up to it — those are dropped). */
  snapshot(after: number, max = 500): {
    state: MeetingSessionState; ended: boolean; endReason: MeetingEndReason | null; selectorVersion: string | null;
    events: MeetingEvent[]; nextSeq: number; gap: boolean;
  } {
    const a = Math.max(0, Math.floor(Number(after) || 0));
    this.events = this.events.filter((e) => e.seq > a);
    const gap = this.events.length > 0 && this.events[0].seq > a + 1;
    const events = this.events.slice(0, Math.max(1, Math.min(1000, max)));
    return {
      state: this.state,
      ended: this.state === 'ended',
      endReason: this.endReason,
      selectorVersion: this.selectorVersion,
      events,
      nextSeq: events.length ? events[events.length - 1].seq : a,
      gap,
    };
  }

  // ── page helpers (call only under the lock) ───────────────────────────────

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async evalSafe<T>(script: string): Promise<T | null> {
    if (!this.page) return null;
    try {
      return await this.page.evaluate<T>(script);
    } catch {
      return null; // navigating / torn down
    }
  }

  private async click(selectors: string[]): Promise<boolean> {
    if (!this.page || !selectors.length) return false;
    const at = await this.evalSafe<LocateResult | null>(locateScript(selectors));
    if (!at) return false;
    try {
      if (this.page.mouse) await this.page.mouse.click(at.x, at.y);
      else await this.evalSafe<boolean>(clickScript([at.selector]));
      return true;
    } catch {
      return !!(await this.evalSafe<boolean>(clickScript([at.selector])));
    }
  }

  private async typeInto(selectors: string[], text: string, opts: { clear: boolean; submit: boolean }): Promise<boolean> {
    if (!this.page) return false;
    const focused = await this.evalSafe<boolean>(focusScript(selectors, opts.clear));
    if (!focused) return false;
    try {
      if (!this.page.keyboard) throw new Error('no keyboard');
      await this.page.keyboard.insertText(text);
      if (opts.submit) await this.page.keyboard.press('Enter');
      return true;
    } catch {
      const ok = !!(await this.evalSafe<boolean>(setValueScript(selectors, text)));
      return ok;
    }
  }

  private async pickSet(): Promise<void> {
    const idx = await this.evalSafe<number>(pickSetScript(this.adapter.selectorSets.map((s) => s.fingerprint)));
    // No fingerprint on screen (a lobby, a dialog): keep the set already in use.
    if ((typeof idx !== 'number' || idx < 0) && this.selectorVersion) return;
    const chosen = typeof idx === 'number' && idx >= 0 ? this.adapter.selectorSets[idx] : this.adapter.selectorSets[0];
    if (chosen.version !== this.selectorVersion) {
      this.set = chosen;
      this.selectorVersion = chosen.version;
      this.emit({ type: 'notice', code: 'selector_set', detail: chosen.version });
    }
  }

  private probe(): Promise<ProbeResult | null> {
    return this.evalSafe<ProbeResult>(probeScript(this.set));
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  start(): Promise<void> {
    if (!this.runPromise) this.runPromise = this.run();
    return this.runPromise;
  }

  /** Ask the session to leave at its next tick (posting `message` first when given). */
  requestLeave(reason: MeetingEndReason = 'requested', message: string | null = null): void {
    if (this.state === 'ended' || this.leaveRequest) return;
    this.leaveRequest = { reason, message: message ? String(message).slice(0, MEETING_LIMITS.chatMaxChars) : null };
  }

  /** Post a chat message now (joined only). */
  async postChat(text: string): Promise<{ ok: boolean; error?: string }> {
    const msg = String(text ?? '').trim().slice(0, MEETING_LIMITS.chatMaxChars);
    if (!msg) return { ok: false, error: 'empty message' };
    if (this.state !== 'joined') return { ok: false, error: `not in the meeting (state ${this.state})` };
    return this.withLock(() => this.postChatLocked(msg));
  }

  private async postChatLocked(msg: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.page) return { ok: false, error: 'no page' };
    let open = (await this.probe())?.chatOpen ?? false;
    for (let i = 0; !open && i < 3; i += 1) {
      await this.click(this.set.chat.open);
      await this.sleep(Math.min(400, this.t.tickMs));
      open = (await this.probe())?.chatOpen ?? false;
    }
    if (!open) return { ok: false, error: 'could not open the meeting chat' };
    const typed = await this.typeInto(this.set.chat.input, msg, { clear: true, submit: false });
    if (!typed) return { ok: false, error: 'could not find the chat box' };
    const sent = (await this.click(this.set.chat.send)) || (await this.pressEnter());
    if (!sent) return { ok: false, error: 'could not send' };
    this.posted.push(msg.replace(/\s+/g, ' ').trim());
    while (this.posted.length > 50) this.posted.shift();
    return { ok: true };
  }

  private async pressEnter(): Promise<boolean> {
    try {
      if (!this.page?.keyboard) return false;
      await this.page.keyboard.press('Enter');
      return true;
    } catch {
      return false;
    }
  }

  private async run(): Promise<void> {
    const started = this.now();
    try {
      this.page = await this.deps.openPage(this.opts.audioFallback ? AUDIO_CAPTURE_INIT : null);
      this.setState('navigating');
      await this.page.goto(this.adapter.joinUrl(this.opts.url), { waitUntil: 'domcontentloaded', timeout: 45_000 });
      this.setState('prejoin');
      const joined = await this.joinPhase(started);
      if (!joined) return;
      await this.inCall(started);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (this.state !== 'ended') await this.finish('error', msg.slice(0, 300));
    } finally {
      await this.teardown();
    }
  }

  private async joinPhase(started: number): Promise<boolean> {
    const prejoinDeadline = started + this.t.prejoinTimeoutMs;
    let lobbySince: number | null = null;
    let joinClicks = 0;
    let lastJoinAt = 0;
    while (this.state !== 'ended') {
      if (this.leaveRequest) { await this.finish(this.leaveRequest.reason); return false; }
      const outcome = await this.withLock(async () => {
        await this.pickSet();
        const p = await this.probe();
        if (!p) return 'wait';
        if (p.admitted && !p.lobby) return 'joined';
        if (p.removed) return 'removed';
        if (p.denied) return 'denied';
        if (p.signInRequired && !p.admitted) return 'sign_in_required';
        if (p.ended && !p.admitted) return 'ended';
        if (p.lobby) return 'lobby';
        // Pre-join: one step per tick, in order. The name must read back as
        // typed before join is pressed; join is not pressed twice in a row
        // while the page is still moving to the lobby.
        if (p.hasContinueInBrowser) { await this.click(this.set.prejoin.continueInBrowser); return 'wait'; }
        if (p.hasDismiss) { await this.click(this.set.prejoin.dismiss); return 'wait'; }
        if (p.hasNameInput && p.nameValue.trim() !== this.opts.botName) {
          await this.typeInto(this.set.prejoin.nameInput, this.opts.botName, { clear: true, submit: false });
          return 'wait';
        }
        if (p.micOn) { await this.click(this.set.prejoin.micOff); return 'wait'; }
        if (p.cameraOn) { await this.click(this.set.prejoin.cameraOff); return 'wait'; }
        if (p.hasJoin && this.now() - lastJoinAt > 3 * this.t.tickMs) {
          if (await this.click(this.set.prejoin.join)) { joinClicks += 1; lastJoinAt = this.now(); }
        }
        return 'wait';
      });
      if (outcome === 'joined') { this.setState('joined'); return true; }
      if (outcome === 'removed' || outcome === 'denied' || outcome === 'sign_in_required' || outcome === 'ended') {
        await this.finish(outcome);
        return false;
      }
      const now = this.now();
      if (outcome === 'lobby') {
        if (lobbySince === null) { lobbySince = now; this.setState('lobby'); }
        if (now - lobbySince > this.opts.lobbyTimeoutMs) { await this.finish('lobby_timeout'); return false; }
      } else if (lobbySince === null && now > prejoinDeadline) {
        await this.finish('join_failed', joinClicks ? 'pressed join but was never admitted or put in a lobby' : 'could not find the join controls');
        return false;
      }
      await this.sleep(this.t.tickMs);
    }
    return false;
  }

  private async inCall(started: number): Promise<void> {
    const joinedAt = this.now();
    await this.withLock(() => this.pickSet());
    let captionTries = 0;
    let chatTries = 0;
    let announced = !this.opts.announce;
    let captionsOn = false;
    let captionsReported = false;
    let captionsGaveUp = !this.opts.captions;
    let missedAdmitted = 0;
    let sawOthers = false;
    let aloneSince: number | null = null;

    while (this.state === 'joined') {
      if (this.leaveRequest) { await this.leave(this.leaveRequest.reason, this.leaveRequest.message); return; }
      const stop = await this.withLock(async (): Promise<{ reason: MeetingEndReason; detail?: string } | null> => {
        const p = await this.probe();
        if (!p) return null;
        if (p.removed) return { reason: 'removed' };
        if (p.ended && !p.admitted) return { reason: 'ended' };
        if (!p.admitted) {
          missedAdmitted += 1;
          if (missedAdmitted >= this.t.missedAdmittedTicks) return { reason: 'ended', detail: 'the call controls disappeared' };
        } else {
          missedAdmitted = 0;
        }

        // Captions: turn them on (bounded attempts), then read them.
        captionsOn = p.captionsOn;
        if (!captionsOn && !captionsGaveUp) {
          captionTries += 1;
          await this.enableCaptions(captionTries);
          if (captionTries >= this.t.captionAttempts) {
            captionsGaveUp = true;
            this.emit({ type: 'notice', code: 'captions_unavailable', detail: this.selectorVersion ?? undefined });
            if (this.opts.audioFallback) await this.startAudio();
          }
        } else if (captionsOn && !captionsReported) {
          captionsReported = true;
          this.emit({ type: 'notice', code: 'captions_on' });
        }
        if (captionsOn) {
          const entries = await this.evalSafe<ScrapedEntry[] | null>(captionsScript(this.set));
          if (entries) {
            const mine = entries.filter((e) => !isSelfSpeaker(String(e.speaker ?? ''), this.opts.botName));
            for (const line of this.merger.push(mine, this.now())) {
              this.names.add(line.speaker);
              this.emit({ type: 'caption', ...line });
              if (isLeaveCommand(line.text, { spoken: true, wakeWords: this.opts.wakeWords })) return { reason: 'leave_command', detail: 'spoken' };
            }
            for (const open of this.merger.openText()) {
              if (isLeaveCommand(open.text, { spoken: true, wakeWords: this.opts.wakeWords })) return { reason: 'leave_command', detail: 'spoken' };
            }
          }
        }

        // Chat: open it (bounded attempts), announce once, then read it.
        if (!p.chatOpen && chatTries < this.t.chatAttempts) {
          chatTries += 1;
          await this.click(this.set.chat.open);
        }
        if (!announced && (p.chatOpen || chatTries >= this.t.chatAttempts)) {
          announced = true;
          const r = await this.postChatLocked(this.opts.announce as string);
          this.emit({ type: 'notice', code: r.ok ? 'announced' : 'announce_failed', ...(r.error ? { detail: r.error } : {}) });
        }
        if (p.chatOpen) {
          const msgs = await this.evalSafe<Array<{ sender: string | null; text: string }> | null>(chatScript(this.set));
          if (msgs) {
            for (const m of this.chats.push(msgs)) {
              const self = isSelfSpeaker(m.sender, this.opts.botName) || this.posted.includes(m.text);
              if (!self) this.names.add(m.sender);
              this.emit({ type: 'chat', sender: m.sender, text: m.text, self });
              if (!self && isLeaveCommand(m.text, { wakeWords: this.opts.wakeWords })) return { reason: 'leave_command', detail: 'chat' };
            }
          }
        }

        // Audio fallback segments.
        if (this.audioRunning) {
          const chunks = await this.evalSafe<Array<{ mime: string; b64: string; ms: number; at: number }>>(AUDIO_DRAIN_SCRIPT);
          for (const c of chunks ?? []) this.emit({ type: 'audio', mime: c.mime, dataBase64: c.b64, durationMs: c.ms, startedAt: c.at });
        }

        // Participants and "left alone".
        if (p.participantCount !== this.lastCount) {
          this.lastCount = p.participantCount;
          this.emit({ type: 'participants', count: p.participantCount, names: [...this.names].slice(0, 100) });
        }
        const now = this.now();
        if (typeof p.participantCount === 'number') {
          if (p.participantCount > 1) { sawOthers = true; aloneSince = null; }
          else if (aloneSince === null) aloneSince = now;
          if (aloneSince !== null) {
            const limit = sawOthers ? this.opts.aloneTimeoutMs : this.opts.emptyTimeoutMs;
            if (now - aloneSince >= limit) return { reason: 'alone', detail: sawOthers ? 'everyone else left' : 'nobody else joined' };
          }
        }
        if (now - joinedAt >= this.opts.maxDurationMs || now - started >= this.opts.maxDurationMs + this.t.prejoinTimeoutMs + this.opts.lobbyTimeoutMs) {
          return { reason: 'max_duration' };
        }
        return null;
      });
      if (stop) {
        if (stop.reason === 'removed' || stop.reason === 'ended') await this.finish(stop.reason, stop.detail);
        else await this.leave(stop.reason, null, stop.detail);
        return;
      }
      await this.sleep(this.t.tickMs);
    }
  }

  private async enableCaptions(attempt: number): Promise<void> {
    const c = this.set.captions;
    // Rotate through the ways to turn them on: buttons, menu sequences, then keys.
    const ways: Array<() => Promise<unknown>> = [];
    if (c.toggle.length) ways.push(() => this.click(c.toggle));
    for (const seq of c.toggleSequences) {
      ways.push(async () => {
        for (const step of seq) {
          if (!(await this.click([step]))) return;
          await this.sleep(Math.min(300, this.t.tickMs));
        }
      });
    }
    for (const key of c.toggleKeys) {
      ways.push(async () => { try { await this.page?.keyboard?.press(key); } catch { /* ignore */ } });
    }
    if (!ways.length) return;
    await ways[Math.max(0, attempt - 1) % ways.length]();
  }

  private async startAudio(): Promise<void> {
    const status = await this.evalSafe<{ tracks: number } | null>(AUDIO_STATUS_SCRIPT);
    const ok = status ? await this.evalSafe<boolean>(audioStartScript(this.opts.audioSegmentMs)) : false;
    this.audioRunning = !!ok;
    this.emit({ type: 'notice', code: ok ? 'audio_capture_started' : 'audio_unavailable', detail: status ? `${status.tracks} remote audio track(s)` : 'capture not installed' });
  }

  /** Leave on our own initiative: optional farewell, click leave (+ confirm), then finish. */
  private async leave(reason: MeetingEndReason, message: string | null, detail?: string): Promise<void> {
    if (this.state === 'ended') return;
    this.setState('leaving');
    await this.withLock(async () => {
      if (message) await this.postChatLocked(message).catch(() => undefined);
      let clicked = false;
      let confirmed = false;
      if (await this.click(this.set.leave.button)) {
        clicked = true;
        await this.sleep(Math.min(500, this.t.tickMs));
        confirmed = await this.click(this.set.leave.confirm);
      }
      // Closing the context ends the guest's connection either way; the
      // notice says whether the platform saw a proper hang-up.
      this.emit({ type: 'notice', code: clicked ? 'left_by_button' : 'leave_button_missing', ...(confirmed ? { detail: 'confirmed' } : {}) });
    });
    await this.finish(reason, detail);
  }

  private async finish(reason: MeetingEndReason, detail?: string): Promise<void> {
    if (this.state === 'ended') return;
    if (this.audioRunning) {
      await this.evalSafe(AUDIO_STOP_SCRIPT);
      const chunks = await this.evalSafe<Array<{ mime: string; b64: string; ms: number; at: number }>>(AUDIO_DRAIN_SCRIPT);
      for (const c of chunks ?? []) this.emit({ type: 'audio', mime: c.mime, dataBase64: c.b64, durationMs: c.ms, startedAt: c.at });
      this.audioRunning = false;
    }
    for (const line of this.merger.flush(this.now())) this.emit({ type: 'caption', ...line });
    this.endReason = reason;
    this.endedAt = this.now();
    this.state = 'ended';
    this.emit({ type: 'ended', reason, ...(detail ? { detail } : {}) });
    this.deps.log?.(`meeting ${this.opts.sessionId.slice(0, 20)} ended: ${reason}${detail ? ` (${detail})` : ''}`);
  }

  private async teardown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.page = null;
    try { await this.deps.close(); } catch { /* best-effort */ }
  }

  /** Close now (service shutdown). */
  async abort(): Promise<void> {
    if (this.state !== 'ended') await this.finish('error', 'browser service shutting down');
    await this.teardown();
  }
}
