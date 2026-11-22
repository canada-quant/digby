/**
 * Shortcuts hand-over (SUP-8) — pure, unit-tested (pending-intent.test.ts).
 *
 * The iOS App Intents ("Ask Digby", "Hand off to [agent]", "Open [agent]",
 * "Show my approvals" — plugins/ios-intents/DigbyAppIntents.swift) run in the
 * app's own process but never touch the session: the refresh token stays in
 * the app's Keychain item and is NOT shared with any extension or keychain
 * access group. Instead the intent writes a one-shot request into the App
 * Group store under PENDING_INTENT_SLOT and opens digby://intent/<id>; the app
 * (app/intent/[id].tsx) completes it with its normal, authenticated client.
 *
 * Why the id round-trip: only code signed into the app's App Group can write
 * that store, so a request that is present, matches the URL's id and is fresh
 * really came from the user's own Shortcut. A digby://intent/<id> link from a
 * web page or another app finds nothing and does nothing.
 *
 * NOTHING HERE APPROVES ANYTHING: the kinds are ask (start a chat), handoff
 * (give an agent a task — its consequential steps still wait for approval),
 * open_agent and approvals (navigation only).
 */

export const PENDING_INTENT_SLOT = 'digby.pendingIntent.v1';
/** A request older than this is refused (the user ran the shortcut, then nothing happened for a while). */
export const PENDING_INTENT_MAX_AGE_MS = 2 * 60_000;
export const INTENT_TEXT_MAX = 8000;

const ID = /^[A-Za-z0-9_-]{8,128}$/;
const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type PendingIntent =
  | { id: string; kind: 'ask'; text: string; createdAt: number }
  | { id: string; kind: 'handoff'; agentId: string; text: string; createdAt: number }
  | { id: string; kind: 'open_agent'; agentId: string; createdAt: number }
  | { id: string; kind: 'approvals'; createdAt: number };

export type PendingIntentCheck = { ok: true; intent: PendingIntent } | { ok: false; reason: 'missing' | 'mismatch' | 'expired' | 'invalid' };

/**
 * Validate what the App Group store holds against the id in the opened URL.
 * `createdAt` is seconds or milliseconds since the epoch (Swift writes seconds).
 */
export function checkPendingIntent(raw: string | null | undefined, urlId: string, nowMs: number): PendingIntentCheck {
  if (!raw) return { ok: false, reason: 'missing' };
  let v: any;
  try {
    v = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !ID.test(v.id)) return { ok: false, reason: 'invalid' };
  if (!ID.test(urlId) || v.id !== urlId) return { ok: false, reason: 'mismatch' };
  const created = typeof v.createdAt === 'number' && Number.isFinite(v.createdAt) ? (v.createdAt < 1e12 ? v.createdAt * 1000 : v.createdAt) : NaN;
  if (!Number.isFinite(created) || nowMs - created > PENDING_INTENT_MAX_AGE_MS || created - nowMs > 60_000) return { ok: false, reason: 'expired' };
  const text = typeof v.text === 'string' ? v.text.trim().slice(0, INTENT_TEXT_MAX) : '';
  switch (v.kind) {
    case 'ask':
      return text ? { ok: true, intent: { id: v.id, kind: 'ask', text, createdAt: created } } : { ok: false, reason: 'invalid' };
    case 'handoff':
      return text && typeof v.agentId === 'string' && AGENT_ID.test(v.agentId)
        ? { ok: true, intent: { id: v.id, kind: 'handoff', agentId: v.agentId, text, createdAt: created } }
        : { ok: false, reason: 'invalid' };
    case 'open_agent':
      return typeof v.agentId === 'string' && AGENT_ID.test(v.agentId)
        ? { ok: true, intent: { id: v.id, kind: 'open_agent', agentId: v.agentId, createdAt: created } }
        : { ok: false, reason: 'invalid' };
    case 'approvals':
      return { ok: true, intent: { id: v.id, kind: 'approvals', createdAt: created } };
    default:
      return { ok: false, reason: 'invalid' };
  }
}

/** A chat title from the first words of an "Ask Digby" request. */
export function chatTitleFrom(text: string, max = 60): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one || 'New chat';
}
