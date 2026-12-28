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

import { randomUUID } from 'crypto';
import logger from '../../../utils/logger';
import { BrowserDriver, BrowserTabInfo, LiveViewFrame } from './types';
import { reduceErrorText, reduceObsUrl } from './report-guard';
import {
  BrowserRunRecord,
  PROCESS_INSTANCE_ID,
  TAKEOVER_IDLE_MS,
  TAKEOVER_MAX_MS,
  TAKEOVER_REQUEST_TTL_MS,
  TakeoverRecord,
  TakeoverRelayCommand,
  clearTakeover,
  getBrowserRun,
  getTakeover,
  getTakeoverFrame,
  getTakeoverResult,
  postTakeoverCommand,
  putBrowserRun,
  putTakeover,
  putTakeoverFrame,
  putTakeoverResult,
  takeTakeoverCommand,
} from './run-control';

export interface TakeoverRunContext {
  runId: string;
  userId: string;
  driver: BrowserDriver;
  driverKind: 'cloud' | 'local' | 'hosted' | 'desktop';
  /** Hosted session key for pumping cross-box takeover relay commands. */
  sessionKey?: string | null;
  /** Ticket c8c54edb — the stable id of the run's OWN hosted tab (hosted
   *  driver), so relayed takeover input/frames hit the run's page, never
   *  whichever tab another run or the user has active in the shared context. */
  tabId?: () => string | null;
  /** Adopt the tab the run RECORD names now into the driver — called before
   *  the fresh observation at hand-back (the user may have switched tabs). */
  syncTab?: () => Promise<void>;
  sendEvent: (type: string, data: any) => void;
  /** The run's scrubber (identity for a run that handled no credentials). */
  scrub: (text: string) => string;
  /** Emit a fresh live-view frame through the existing stream. */
  emitLiveFrame: (url?: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  /** Optional monotonic clock for deterministic tests (defaults to Date.now). */
  now?: () => number;
  pollMs?: number;
  idleMs?: number;
  maxMs?: number;
  /** Optional reason shown in the native desktop sidebar banner during takeover. */
  takeoverReason?: string;
}

export type TakeoverEndReason = 'handed_back' | 'idle' | 'max' | 'ended';

export interface TakeoverOutcome {
  reason: TakeoverEndReason;
  pausedMs: number;
  /** The note for the model: the user acted, plus a fresh observation. */
  note: string;
  url?: string;
}

import {
  clearBrowserLiveActivityToken,
  clientBrowserDisplayName,
  getBrowserLiveActivityToken,
  isClientBrowserPlatformMobile,
} from './desktop-sidebar-relay';

function driverPlatform(driver: BrowserDriver): string {
  return typeof driver.clientPlatform === 'function' ? driver.clientPlatform() : 'mac';
}

async function pushLiveActivityTakeover(
  ctx: TakeoverRunContext,
  opts: { status: string; needsTakeover: boolean; reason?: string; domain?: string; event?: 'update' | 'end' },
): Promise<void> {
  try {
    const token = await getBrowserLiveActivityToken(ctx.userId, ctx.runId);
    if (!token) return;
    const pushMod = await import('../push/push.service') as {
      sendApnsLiveActivityUpdate?: (token: string, payload: Record<string, unknown>) => Promise<void>;
    };
    if (typeof pushMod.sendApnsLiveActivityUpdate !== 'function') return;
    await pushMod.sendApnsLiveActivityUpdate(token, {
      event: opts.event ?? 'update',
      contentState: {
        domain: opts.domain || 'Digby Browser',
        status: opts.status,
        step: 0,
        needsTakeover: opts.needsTakeover,
        ...(opts.reason ? { reason: opts.reason.slice(0, 140) } : {}),
      },
      ...(opts.needsTakeover
        ? {
          alert: {
            title: 'Your turn in Digby Browser',
            body: opts.reason ? opts.reason.slice(0, 140) : 'Tap to take over and continue.',
          },
        }
        : {}),
    });
    if (opts.event === 'end') {
      await clearBrowserLiveActivityToken(ctx.userId, ctx.runId);
    }
  } catch { /* best-effort Live Activity push */ }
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
  const nowFn = ctx.now ?? Date.now;
  const rec = await getTakeover(ctx.runId).catch(() => null);
  if (!rec || rec.state !== 'requested' || rec.userId !== ctx.userId) return null;
  if (nowFn() - rec.requestedAt > TAKEOVER_REQUEST_TTL_MS) { await clearTakeover(ctx.runId).catch(() => {}); return null; }

  const sleep = ctx.sleep ?? defaultSleep;
  const pollMs = ctx.pollMs ?? 500;
  // On the native desktop sidebar browser, the user clicks/types directly in
  // the real macOS WKWebView (no HTTP input pings), so allow a generous idle
  // window before auto-handback unless a test overrides idleMs.
  const idleMs = ctx.idleMs ?? (ctx.driverKind === 'desktop' ? 5 * 60_000 : TAKEOVER_IDLE_MS);
  const maxMs = ctx.maxMs ?? TAKEOVER_MAX_MS;
  const started = nowFn();
  const active: TakeoverRecord = { ...rec, state: 'active', activatedAt: started, lastActivityAt: started };
  await putTakeover(active);
  if (ctx.driverKind === 'desktop' && typeof (ctx.driver as any).setBanner === 'function') {
    await (ctx.driver as any).setBanner('takeover', { runId: ctx.runId, reason: ctx.takeoverReason }).catch(() => {});
  }
  const clientPlat = ctx.driverKind === 'desktop' ? driverPlatform(ctx.driver) : 'mac';
  const clientMobile = isClientBrowserPlatformMobile(clientPlat);
  frame(ctx, 'active', { idleMs });
  void pushLiveActivityTakeover(ctx, {
    status: 'Your turn',
    needsTakeover: true,
    reason: ctx.takeoverReason,
  });
  ctx.sendEvent('progress', {
    message: ctx.driverKind === 'desktop'
      ? (clientMobile
        ? `You are in control of your ${clientBrowserDisplayName(clientPlat)} — interact directly below, then tap "Hand back" when done.`
        : 'You are in control of the native macOS sidebar browser — click directly there, then press "Hand back" when done.')
      : 'You are in control of the browser — Digby is paused. Press "Hand back" when you are done.',
    stage: 'browsing',
  });
  logger.info(`browser agent: takeover active for run ${ctx.runId}`);

  let reason: TakeoverEndReason = 'ended';
  let lastFramePushAt = 0;
  const pumpPollMs = ctx.pollMs ?? 80;
  // The run RECORD is the source of truth for the run's tab: the user may have
  // switched tabs during the takeover (which rewrites it). ctx.tabId is only
  // the in-memory fallback.
  const runTab = async (): Promise<string | undefined> => {
    const rec = await getBrowserRun(ctx.runId).catch(() => null);
    // A record that names NO tab (the user closed the run's tab) means exactly
    // that; only a missing record falls back to the in-memory id.
    if (rec) return rec.tabId || undefined;
    return ctx.tabId?.() || undefined;
  };
  // A tab the USER picked or closed in the tab bar becomes the run's tab, so
  // frames, input and the agent's steps after hand-back follow their choice.
  const adoptUserTabChoice = async (cmd: TakeoverRelayCommand, res: { ok: boolean; tabId?: string; tabs?: Array<{ id?: string }> }): Promise<void> => {
    if (!res.ok || cmd.kind === 'input' || (cmd.action !== 'switch_tab' && cmd.action !== 'close_tab')) return;
    const cur = await getBrowserRun(ctx.runId).catch(() => null);
    if (!cur) return;
    if (cmd.action === 'switch_tab') {
      if (res.tabId && res.tabId !== cur.tabId) await putBrowserRun({ ...cur, tabId: res.tabId }).catch(() => {});
      return;
    }
    if (cur.tabId && !(res.tabs ?? []).some((t) => t.id === cur.tabId)) {
      await putBrowserRun({ ...cur, tabId: null }).catch(() => {});
    }
  };
  const pushRelayedFrame = async (): Promise<LiveViewFrame | null> => {
    if (ctx.driverKind !== 'hosted' || !ctx.sessionKey) return null;
    try {
      const { sessionBrowserAction } = await import('./session-browser-client');
      const tab = await runTab();
      const res = await sessionBrowserAction(ctx.sessionKey, { name: 'screenshot', imageFormat: 'jpeg', quality: 72, ...(tab ? { tabId: tab } : {}) }, 15_000);
      if (!res.ok || !res.screenshotBase64) return null;
      const f: LiveViewFrame = {
        screenshotBase64: res.screenshotBase64,
        mime: res.mime || 'image/jpeg',
        url: res.url,
        ...(res.tabs ? { tabs: res.tabs } : {}),
      };
      lastFramePushAt = nowFn();
      await putTakeoverFrame(ctx.runId, { ...f, ts: lastFramePushAt }).catch(() => {});
      return f;
    } catch {
      return null;
    }
  };
  const executeRelayed = async (cmd: TakeoverRelayCommand): Promise<void> => {
    if (ctx.driverKind !== 'hosted' || !ctx.sessionKey) {
      await putTakeoverResult(ctx.runId, cmd.id, { ok: false, error: 'This browser cannot be taken over.' }).catch(() => {});
      return;
    }
    try {
      const { sessionBrowserAction } = await import('./session-browser-client');
      const tab = await runTab();
      const pinned = tab ? { tabId: tab } : {};
      // c8c54edb: input / navigation / viewport act on the run's own tab; an
      // explicit switch_tab / close_tab keeps the index the user picked.
      const action = cmd.kind === 'input'
        ? { name: 'input', input: cmd.input, ...pinned }
        : cmd.action === 'goto'
          ? { name: 'navigate', url: cmd.url, ...pinned }
          : cmd.action === 'switch_tab' || cmd.action === 'close_tab'
            ? { name: cmd.action, tabIndex: cmd.tabIndex }
            : cmd.action === 'viewport'
              ? { name: 'viewport', width: cmd.width, height: cmd.height, ...pinned }
              : { name: cmd.action, ...pinned };
      const res = await sessionBrowserAction(ctx.sessionKey, action, 20_000);
      await adoptUserTabChoice(cmd, res);
      const skipFrame = cmd.kind === 'input' && (cmd.input?.type === 'move' || cmd.input?.type === 'down'
        || cmd.input?.type === 'key' || cmd.input?.type === 'text');
      const outcome = {
        ok: res.ok,
        ...(res.ok ? {} : { error: reduceErrorText(res.error || 'browser action failed').slice(0, 200) }),
        url: res.url,
        ...(res.tabs ? { tabs: res.tabs } : {}),
      };
      // Ticket a8eb224d (audit): the input's OUTCOME is published before its
      // frame. The web box waits on this key; a screenshot taken first could
      // spend the caller's whole budget while the input had already landed.
      if (cmd.kind === 'input' && res.ok && !skipFrame) await putTakeoverResult(ctx.runId, cmd.id, outcome).catch(() => {});
      const frame = res.ok && !skipFrame ? await pushRelayedFrame() : null;
      await putTakeoverResult(ctx.runId, cmd.id, { ...outcome, ...(frame ? { frame } : {}) }).catch(() => {});
    } catch (e: any) {
      await putTakeoverResult(ctx.runId, cmd.id, { ok: false, error: reduceErrorText(e?.message || e).slice(0, 200) }).catch(() => {});
    }
  };

  // Seed initial frame in shared store so a remote web box streaming /takeover/stream sees pixels immediately.
  if (ctx.driverKind === 'hosted' && ctx.sessionKey && !ctx.pollMs) {
    void pushRelayedFrame();
  }

  for (;;) {
    // Drain any cross-box takeover commands queued by a web instance on another host.
    let drained = false;
    for (let i = 0; i < 8; i++) {
      const cmd = await takeTakeoverCommand(ctx.runId).catch(() => null);
      if (!cmd) break;
      drained = true;
      await executeRelayed(cmd);
    }
    if (!drained) await sleep(pumpPollMs);
    const cur = await getTakeover(ctx.runId).catch(() => null);
    const now = nowFn();
    if (!cur) { reason = 'ended'; break; }
    if (cur.state === 'handed_back') { reason = 'handed_back'; break; }
    if (now - (cur.lastActivityAt || started) >= idleMs) { reason = 'idle'; break; }
    if (now - started >= maxMs) { reason = 'max'; break; }
    // Refresh relayed frame periodically on real runs for remote web viewers.
    if (ctx.driverKind === 'hosted' && ctx.sessionKey && !ctx.pollMs && now - lastFramePushAt >= 450) {
      await pushRelayedFrame();
    }
  }
  await clearTakeover(ctx.runId).catch(() => {});
  if (ctx.driverKind === 'desktop' && typeof (ctx.driver as any).setBanner === 'function') {
    await (ctx.driver as any).setBanner('driving', { runId: ctx.runId }).catch(() => {});
  }
  const pausedMs = nowFn() - started;
  frame(ctx, 'ended', { reason });
  void pushLiveActivityTakeover(ctx, {
    status: 'Resuming…',
    needsTakeover: false,
  });
  ctx.sendEvent('progress', {
    message: reason === 'handed_back' ? 'Thanks — Digby has the browser again.'
      : reason === 'idle' ? 'No input for a while — Digby took the browser back.'
      : 'Digby has the browser again.',
    stage: 'browsing',
  });
  logger.info(`browser agent: takeover ended for run ${ctx.runId} (${reason}, ${Math.round(pausedMs / 1000)}s)`);

  // The run's tab may have changed during the takeover (the user switched or
  // closed tabs): adopt it BEFORE the fresh observation, so the model reads the
  // page the run continues in.
  if (ctx.syncTab) await ctx.syncTab().catch(() => {});
  // A fresh observation for the model — the page may have changed under it.
  let url: string | undefined;
  let content = '';
  try {
    const obs = await ctx.driver.execute({ name: 'get_content', format: 'text' });
    // the raw URL (userinfo, query) never reaches the model-facing note
    url = obs.url ? reduceObsUrl(obs.url) : obs.url;
    content = obs.ok ? (obs.content || '') : `(could not read the page: ${reduceErrorText(obs.error) || 'unknown error'})`;
  } catch (e: any) {
    content = `(could not read the page: ${reduceErrorText(e?.message || e)})`;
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
  // On the native macOS sidebar browser, the user is already looking at the
  // live 120fps WKWebView pane — activate takeover immediately with the native
  // toolbar banner so they can click right away and press "Hand back" in one step.
  if (ctx.driverKind === 'desktop') {
    const now = Date.now();
    await putTakeover({
      runId: ctx.runId,
      userId: ctx.userId,
      state: 'requested',
      requestedAt: now,
      lastActivityAt: now,
    });
    return runPendingTakeover({ ...ctx, takeoverReason: reason });
  }
  const sleep = ctx.sleep ?? defaultSleep;
  const pollMs = ctx.pollMs ?? 500;
  frame(ctx, 'offered', { reason });
  void pushLiveActivityTakeover(ctx, {
    status: 'Needs your input',
    needsTakeover: true,
    reason,
  });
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

export type TakeoverNavAction =
  | { action: 'goto'; url: string }
  | { action: 'back' | 'forward' | 'reload' }
  | { action: 'switch_tab' | 'close_tab'; tabIndex: number }
  | { action: 'viewport'; width: number; height: number };

function isRemoteRun(run: BrowserRunRecord): boolean {
  return Boolean(run.ownerInstanceId && run.ownerInstanceId !== PROCESS_INSTANCE_ID);
}

/** Ticket a8eb224d — covers the pump's own worst case for one input (20 s
 *  service call + headroom) instead of answering "Timed out" at 10 s. */
export const RELAY_INPUT_WAIT_MS = 35_000;

async function waitRelayResult(runId: string, cmdId: string, timeoutMs = 10_000) {  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await getTakeoverResult(runId, cmdId).catch(() => null);
    if (res) return res;
    await defaultSleep(40);
  }
  return null;
}

/** Forward one input event to the run's browser. Hosted only. */
export async function dispatchTakeoverInput(
  run: BrowserRunRecord,
  input: TakeoverInput,
): Promise<{ ok: boolean; error?: string; url?: string; tabs?: BrowserTabInfo[]; frame?: LiveViewFrame | null }> {
  if (run.driver !== 'hosted' || !run.sessionKey) return { ok: false, error: 'This browser cannot be taken over.' };
  if (isRemoteRun(run)) {
    const id = randomUUID();
    await postTakeoverCommand(run.runId, { id, kind: 'input', input: input as unknown as Record<string, unknown> });
    // Ticket a8eb224d — the run's pump services one command at a time (input up
    // to 20 s, then a frame up to 15 s); a 10 s wait here answered "Timed out"
    // while the input was still being applied.
    const res = await waitRelayResult(run.runId, id, RELAY_INPUT_WAIT_MS);
    if (!res) return { ok: false, error: 'Timed out forwarding input to the browser.' };
    return res;
  }
  const { sessionBrowserAction } = await import('./session-browser-client');
  const res = await sessionBrowserAction(run.sessionKey, { name: 'input', input: input as unknown as Record<string, unknown>, ...(run.tabId ? { tabId: run.tabId } : {}) }, 15_000);
  // The service's error names the event class only (never the typed text).
  return res.ok
    ? { ok: true, url: res.url, ...(res.tabs ? { tabs: res.tabs } : {}) }
    : { ok: false, error: reduceErrorText(res.error || 'input failed').slice(0, 200) };
}

/** Forward a navigation or tab command during an active takeover. Hosted only. */
export async function dispatchTakeoverNav(
  run: BrowserRunRecord,
  nav: TakeoverNavAction,
): Promise<{ ok: boolean; error?: string; url?: string; tabs?: BrowserTabInfo[]; frame?: LiveViewFrame | null }> {
  if (run.driver !== 'hosted' || !run.sessionKey) return { ok: false, error: 'This browser cannot be taken over.' };
  if (isRemoteRun(run)) {
    const id = randomUUID();
    await postTakeoverCommand(run.runId, {
      id,
      kind: 'navigate',
      action: nav.action,
      ...('url' in nav ? { url: nav.url } : {}),
      ...('tabIndex' in nav ? { tabIndex: nav.tabIndex } : {}),
      ...('width' in nav ? { width: nav.width, height: nav.height } : {}),
    });
    const res = await waitRelayResult(run.runId, id, 20_000);
    if (!res) return { ok: false, error: 'Timed out sending navigation to the browser.' };
    return res;
  }
  const { sessionBrowserAction } = await import('./session-browser-client');
  // c8c54edb: navigation during a takeover lands in the run's own tab; a tab
  // the user picked by index keeps that explicit index.
  const pinned = run.tabId ? { tabId: run.tabId } : {};
  const payload = nav.action === 'goto'
    ? { name: 'navigate', url: nav.url, ...pinned }
    : nav.action === 'switch_tab' || nav.action === 'close_tab'
      ? { name: nav.action, tabIndex: nav.tabIndex }
      : nav.action === 'viewport'
        ? { name: 'viewport', width: nav.width, height: nav.height, ...pinned }
        : { name: nav.action, ...pinned };
  const res = await sessionBrowserAction(run.sessionKey, payload, 30_000);
  // The user's own switch/close in the tab bar becomes the run's tab.
  if (res.ok && nav.action === 'switch_tab' && res.tabId && res.tabId !== run.tabId) {
    await putBrowserRun({ ...run, tabId: res.tabId }).catch(() => {});
  } else if (res.ok && nav.action === 'close_tab' && run.tabId && !(res.tabs ?? []).some((t) => t.id === run.tabId)) {
    await putBrowserRun({ ...run, tabId: null }).catch(() => {});
  }
  return res.ok
    ? { ok: true, url: res.url, ...(res.tabs ? { tabs: res.tabs } : {}) }
    : { ok: false, error: reduceErrorText(res.error || 'navigation failed').slice(0, 200) };
}

/** A fresh frame of the run's page for the takeover view. Hosted only. */
export async function takeoverFrame(run: BrowserRunRecord): Promise<LiveViewFrame | null> {
  if (run.driver !== 'hosted' || !run.sessionKey) return null;
  if (isRemoteRun(run)) {
    const relayed = await getTakeoverFrame(run.runId).catch(() => null);
    if (!relayed?.screenshotBase64) return null;
    return {
      screenshotBase64: relayed.screenshotBase64,
      mime: relayed.mime || 'image/jpeg',
      url: relayed.url,
      ...(relayed.tabs ? { tabs: relayed.tabs } : {}),
    };
  }
  const { sessionBrowserAction } = await import('./session-browser-client');
  const res = await sessionBrowserAction(
    run.sessionKey,
    { name: 'screenshot', imageFormat: 'jpeg', quality: 72, ...(run.tabId ? { tabId: run.tabId } : {}) },
    15_000,
  );
  if (!res.ok || !res.screenshotBase64) return null;
  return {
    screenshotBase64: res.screenshotBase64,
    mime: res.mime || 'image/jpeg',
    url: res.url,
    ...(res.tabs ? { tabs: res.tabs } : {}),
  };
}

/** A fresh frame for the run as its RECORD names it now — the user may have
 *  switched tabs since `run` was read (ticket c8c54edb, review P-3). */
export async function freshTakeoverFrame(run: BrowserRunRecord): Promise<LiveViewFrame | null> {
  const cur = await getBrowserRun(run.runId).catch(() => null);
  return takeoverFrame(cur ?? run);
}
