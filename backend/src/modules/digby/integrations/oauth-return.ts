/**
 * Return-to-chat for integration OAuth (ticket 7d5c9365).
 *
 * An in-chat Connect card deep-links the EXISTING provider consent start
 * route with `?returnTo=/digby?chatId=<id>`. The start handler stashes the
 * validated target beside its own OAuth state (same 5-minute TTL, same
 * single-use state key) and the callback, on a SUCCESSFUL connect only, sends
 * the browser back to that chat instead of Account → Integrations.
 *
 * The boundary is unchanged: no token is minted here — consent still runs on
 * the provider's hosted screen, and only a same-origin `/digby` path is ever
 * honoured (open-redirect guard).
 */

import { randomBytes } from 'crypto';

const RETURN_TTL_SECONDS = 300;
const HANDOFF_TTL_SECONDS = 90;

/** Providers an in-chat Connect card can start (the six hosted OAuth flows). */
export const CONNECT_HANDOFF_PROVIDERS = ['google', 'microsoft', 'slack', 'asana', 'x', 'xero'] as const;

/**
 * One-time start handoff (review fix, ticket 7d5c9365). The card's button no
 * longer puts the session token in a navigable URL: the client POSTs with its
 * normal Authorization header, and gets back a single-use id that the browser
 * carries to `GET /integrations/connect/start`. The id lives 90 s and is
 * consumed on first use; it binds the user, the provider and the return target.
 */
export async function issueConnectHandoff(input: { userId: string; provider: string; returnTo: string | null }): Promise<string | null> {
  if (!input.userId || !(CONNECT_HANDOFF_PROVIDERS as readonly string[]).includes(input.provider)) return null;
  try {
    const { default: redisClient } = await import('../../../config/redis');
    const id = randomBytes(24).toString('hex');
    await redisClient.setEx(
      `connect_handoff:${id}`,
      HANDOFF_TTL_SECONDS,
      JSON.stringify({ u: input.userId, p: input.provider, t: input.returnTo }),
    );
    return id;
  } catch {
    return null;
  }
}

/** Read + delete. Null when absent, expired, malformed or of an unknown shape. */
export async function takeConnectHandoff(raw: unknown): Promise<{ userId: string; provider: string; returnTo: string | null } | null> {
  if (typeof raw !== 'string' || !/^[a-f0-9]{48}$/.test(raw)) return null;
  try {
    const { default: redisClient } = await import('../../../config/redis');
    // GETDEL: the read and the delete are ONE atomic step, so two requests
    // carrying the same id cannot both read it before either deletes it.
    const stored = await redisClient.getDel(`connect_handoff:${raw}`);
    if (!stored) return null;
    const v = JSON.parse(stored);
    if (typeof v?.u !== 'string' || !v.u || !(CONNECT_HANDOFF_PROVIDERS as readonly string[]).includes(v.p)) return null;
    return { userId: v.u, provider: v.p, returnTo: v.t ? safeChatReturnTo(v.t) : null };
  } catch {
    return null;
  }
}

/** Accept only a same-origin chat path; everything else is ignored. */
export function safeChatReturnTo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 512) return null;
  if (!value.startsWith('/digby')) return null;
  if (value.startsWith('//') || value.includes('\\') || /[\s]/.test(value)) return null;
  if (!/^\/digby(\?[^#]*)?$/.test(value)) return null;
  return value;
}

/** The return target an in-chat card asks for. */
export function chatReturnTo(chatId: string): string {
  return `/digby?chatId=${encodeURIComponent(chatId)}`;
}

/** Id of the Connect card awaiting this consent, when the target carries one. */
export function connectCardIdFrom(returnTo: string): string | null {
  const m = /[?&]cardId=(cf_[A-Za-z0-9-]+)/.exec(returnTo);
  return m ? m[1] : null;
}

/**
 * Append the `connected=<provider>` marker so the chat can confirm the
 * connection on return. A target already carrying a query keeps it.
 */
export function withConnectedMarker(returnTo: string, provider: string): string {
  return `${returnTo}${returnTo.includes('?') ? '&' : '?'}connected=${encodeURIComponent(provider)}`;
}

/**
 * Stash the validated target together with the user who STARTED the consent.
 * The user binding is what makes the card id safe: the callback only retires a
 * card owned by that same user (see resolveConnectCard).
 */
export async function stashOAuthReturnTo(prefix: string, state: string, raw: unknown, userId?: string): Promise<void> {
  const target = safeChatReturnTo(raw);
  if (!target || !state) return;
  try {
    // Lazy import: this module is pulled in by the lightweight platform-tools
    // registry, and a top-level redis import would run env validation at load.
    const { default: redisClient } = await import('../../../config/redis');
    await redisClient.setEx(`${prefix}_oauth_returnTo:${state}`, RETURN_TTL_SECONDS, JSON.stringify({ t: target, u: typeof userId === 'string' ? userId : '' }));
  } catch {
    // A return-to stash failure must never break the consent start: the user
    // simply lands on the integrations tab instead of back in the chat.
  }
}

/** Read + delete; null when the start was not an in-chat card. */
export async function takeOAuthReturnTo(prefix: string, state: string | undefined | null): Promise<string | null> {
  if (!state) return null;
  const key = `${prefix}_oauth_returnTo:${state}`;
  try {
    const { default: redisClient } = await import('../../../config/redis');
    const raw = await redisClient.get(key);
    if (!raw) return null;
    await redisClient.del(key);
    // Rows written before the user binding carry the bare target: still
    // honoured for the redirect, never for the card.
    let target = safeChatReturnTo(raw);
    let starter = '';
    if (!target) {
      try {
        const v = JSON.parse(raw);
        target = safeChatReturnTo(v?.t);
        starter = typeof v?.u === 'string' ? v.u : '';
      } catch {
        return null;
      }
    }
    if (!target) return null;
    await resolveConnectCard(target, starter, prefix);
    return target;
  } catch {
    // Never fail a SUCCESSFUL connect over the return hop: fall back to the
    // integrations tab.
    return null;
  }
}

/** The chat a return target names. */
export function chatIdFrom(returnTo: string): string | null {
  const m = /[?&]chatId=([^&#]+)/.exec(returnTo);
  try {
    return m ? decodeURIComponent(m[1]) : null;
  } catch {
    return null;
  }
}

/**
 * A successful connect retires the in-chat Connect card that started it, so
 * the chat no longer shows an actionable Connect button. The card id arrives
 * in a URL, so it is trusted only when the row matches the consent on every
 * axis the server knows: same user (the one who started the consent), same
 * chat (the return target's chatId), same provider. Anything else — another
 * user's card, another provider's consent — is left untouched. A failure here
 * never breaks the connect.
 */
async function resolveConnectCard(returnTo: string, starterUserId: string, provider: string): Promise<void> {
  const cardId = connectCardIdFrom(returnTo);
  const chatId = chatIdFrom(returnTo);
  if (!cardId || !starterUserId) return;
  try {
    const { getPendingConfirmation, resolvePendingConfirmation } = await import('../platform/pending-confirmations');
    const row = await getPendingConfirmation(cardId);
    const args = (row?.args && typeof row.args === 'object' ? row.args : {}) as Record<string, unknown>;
    if (
      row?.tool === 'connect_integration' && row.status === 'pending' &&
      row.userId === starterUserId && row.chatId === chatId && args.provider === provider
    ) {
      await resolvePendingConfirmation(cardId, 'consumed', { connected: true, via: 'oauth_callback' });
    }
  } catch {
    // The connection itself already succeeded; a stale card is harmless.
  }
}

/** The success redirect: back to the originating chat, else the integrations tab. */
export function oauthSuccessRedirect(frontendUrl: string, returnTo: string | null, fallbackPath: string): string {
  return returnTo ? `${frontendUrl}${returnTo}` : `${frontendUrl}${fallbackPath}`;
}
