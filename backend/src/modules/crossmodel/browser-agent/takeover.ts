/**
 * AGT-4 — in-app live takeover and hand-back.
 *
 * Protocol (state in run-control.ts, bagent:takeover:<runId>):
 *
 *   1. REQUEST — the owner clicks "Take over" on the live view:
 *      POST /browser-agent/runs/:runId/takeover → state 'requested'. Refused
 *      unless the run is live, is the caller's, and its driver reports
 *      takeoverCapable() (the hosted browser).
 *   2. PAUSE — the run checks between model turns (and right after offering a
 *      takeover at a CAPTCHA). On 'requested' it flips to 'active', emits a
 *      `takeover` frame {state:'active'} and stops: no model call, no action.
 *   3. INPUT — only while 'active' and only from the owner:
 *      POST …/takeover/input forwards one mouse / keyboard / scroll event to
 *      the session's page (browser-service action 'input') and returns a fresh
 *      frame; GET …/takeover/frame polls frames. Input is never logged and never
 *      reaches the model or the transcript. Each event stamps lastActivityAt.
 *   4. HAND BACK — POST …/takeover/hand-back → 'handed_back'. The run takes a
 *      fresh observation and tells the model the user acted (not what they
 *      typed), then continues. With no input for TAKEOVER_IDLE_MS (or after
 *      TAKEOVER_MAX_MS) the run hands itself back the same way.
 *   5. CLEANUP — the record is deleted on hand-back and when the run ends.
 *
 * The local Mac driver is untouched (its ask_user pop-out stays the way to
 * act by hand there); the cloud BrightData browser is not takeover-capable.
 */

import logger from '../../../utils/logger';
import { BrowserDriver, LiveViewFrame } from './types';
import {
  BrowserRunRecord,
  TAKEOVER_IDLE_MS,
  TAKEOVER_MAX_MS,
  TAKEOVER_REQUEST_TTL_MS,
  TakeoverRecord,
  clearTakeover,
  getTakeover,
  putTakeover,
} from './run-control';

export interface TakeoverRunContext {
  runId: string;
  userId: string;
  driver: BrowserDriver;
  driverKind: 'cloud' | 'local' | 'hosted';
  sendEvent: (type: string, data: any) => void;
  /** The run's scrubber (identity for a run that handled no credentials). */
  scrub: (text: string) => string;
  /** Emit a fresh live-view frame through the existing stream. */
  emitLiveFrame: (url?: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  idleMs?: number;
  maxMs?: number;
}

export type TakeoverEndReason = 'handed_back' | 'idle' | 'max' | 'ended';

export interface TakeoverOutcome {
  reason: TakeoverEndReason;
  pausedMs: number;
  /** The note for the model: the user acted, plus a fresh observation. */
  note: string;
  url?: string;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function frame(ctx: TakeoverRunContext, state: 'offered' | 'active' | 'ended', extra: Record<string, unknown> = {}): void {
  ctx.sendEvent('browser-observation', {
    action: 'takeover', ok: true, driver: ctx.driverKind, runId: ctx.runId, takeover: { capable: true, state, ...extra },
  });
}

/**
 * Pause for a takeover the owner has REQUESTED; null when there is none.
 * Resolves when control comes back (hand-back, idle, max, or the record vanished).
 */
export async function runPendingTakeover(ctx: TakeoverRunContext): Promise<TakeoverOutcome | null> {
  const rec = await getTakeover(ctx.runId).catch(() => null);
  if (!rec || rec.state !== 'requested' || rec.userId !== ctx.userId) return null;
  if (Date.now() - rec.requestedAt > TAKEOVER_REQUEST_TTL_MS) { await clearTakeover(ctx.runId).catch(() => {}); return null; }

  const sleep = ctx.sleep ?? defaultSleep;
  const pollMs = ctx.pollMs ?? 500;
  const idleMs = ctx.idleMs ?? TAKEOVER_IDLE_MS;
  const maxMs = ctx.maxMs ?? TAKEOVER_MAX_MS;
  const started = Date.now();
  const active: TakeoverRecord = { ...rec, state: 'active', activatedAt: started, lastActivityAt: started };
  await putTakeover(active);
  frame(ctx, 'active', { idleMs });
  ctx.sendEvent('progress', { message: 'You are in control of the browser — Digby is paused. Press "Hand back" when you are done.', stage: 'browsing' });
  logger.info(`browser agent: takeover active for run ${ctx.runId}`);

  let reason: TakeoverEndReason = 'ended';
  for (;;) {
    await sleep(pollMs);
    const cur = await getTakeover(ctx.runId).catch(() => null);
    const now = Date.now();
    if (!cur) { reason = 'ended'; break; }
    if (cur.state === 'handed_back') { reason = 'handed_back'; break; }
    if (now - (cur.lastActivityAt || started) >= idleMs) { reason = 'idle'; break; }
    if (now - started >= maxMs) { reason = 'max'; break; }
  }
  await clearTakeover(ctx.runId).catch(() => {});
  const pausedMs = Date.now() - started;
  frame(ctx, 'ended', { reason });
  ctx.sendEvent('progress', {
    message: reason === 'handed_back' ? 'Thanks — Digby has the browser again.'
      : reason === 'idle' ? 'No input for a while — Digby took the browser back.'
      : 'Digby has the browser again.',
    stage: 'browsing',
  });
  logger.info(`browser agent: takeover ended for run ${ctx.runId} (${reason}, ${Math.round(pausedMs / 1000)}s)`);

  // A fresh observation for the model — the page may have changed under it.
  let url: string | undefined;
  let content = '';
  try {
    const obs = await ctx.driver.execute({ name: 'get_content', format: 'text' });
    url = obs.url;
    content = obs.ok ? (obs.content || '') : `(could not read the page: ${obs.error || 'unknown error'})`;
  } catch (e: any) {
    content = `(could not read the page: ${e?.message || e})`;
  }
  await ctx.emitLiveFrame(url).catch(() => {});
  const how = reason === 'handed_back' ? 'and handed it back'
    : reason === 'idle' ? 'and stopped giving input, so control returned automatically'
    : 'and control has returned';
  const note = ctx.scrub(
    `[Browser takeover] The user took manual control of the browser for about ${Math.max(1, Math.round(pausedMs / 1000))}s ${how}. ` +
    'They may have signed in, solved a check, or changed the page; what they typed is private and not shown to you. ' +
    'Continue the task from the page as it is NOW (fresh observation below) — do not repeat steps the user already did.\n' +
    `ok=true${url ? `\nurl=${url}` : ''}\ncontent:\n${content}`,
  );
  return { reason, pausedMs, note, url };
}

/**
 * At a blocked page with no computer to fall back to: OFFER the takeover and
 * wait up to `offerMs` for the owner to accept, then run it. Null when nobody
 * took over in time.
 */
export async function offerTakeoverAndWait(ctx: TakeoverRunContext, reason: string, offerMs: number): Promise<TakeoverOutcome | null> {
  const sleep = ctx.sleep ?? defaultSleep;
  const pollMs = ctx.pollMs ?? 500;
  frame(ctx, 'offered', { reason });
  const until = Date.now() + offerMs;
  while (Date.now() < until) {
    const rec = await getTakeover(ctx.runId).catch(() => null);
    if (rec?.state === 'requested') return runPendingTakeover(ctx);
    await sleep(pollMs);
  }
  frame(ctx, 'ended', { reason: 'not_taken' });
  return null;
}

// ── HTTP side (any web instance) ─────────────────────────────────────────────

export type TakeoverInput =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'move' | 'down' | 'up'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { type: 'wheel'; x?: number; y?: number; dx: number; dy: number }
  | { type: 'key'; key: string }
  | { type: 'text'; text: string };

/** Forward one input event to the run's browser. Hosted only. */
export async function dispatchTakeoverInput(run: BrowserRunRecord, input: TakeoverInput): Promise<{ ok: boolean; error?: string; url?: string }> {
  if (run.driver !== 'hosted' || !run.sessionKey) return { ok: false, error: 'This browser cannot be taken over.' };
  const { sessionBrowserAction } = await import('./session-browser-client');
  const res = await sessionBrowserAction(run.sessionKey, { name: 'input', input: input as unknown as Record<string, unknown> }, 15_000);
  // The service's error names the event class only (never the typed text).
  return res.ok ? { ok: true, url: res.url } : { ok: false, error: (res.error || 'input failed').slice(0, 200) };
}

/** A fresh frame of the run's page for the takeover view. Hosted only. */
export async function takeoverFrame(run: BrowserRunRecord): Promise<LiveViewFrame | null> {
  if (run.driver !== 'hosted' || !run.sessionKey) return null;
  const { sessionBrowserAction } = await import('./session-browser-client');
  const res = await sessionBrowserAction(run.sessionKey, { name: 'screenshot' }, 15_000);
  if (!res.ok || !res.screenshotBase64) return null;
  return { screenshotBase64: res.screenshotBase64, mime: 'image/png', url: res.url };
}
