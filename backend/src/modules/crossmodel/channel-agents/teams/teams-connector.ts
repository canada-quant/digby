/**
 * SUP-3 — replying in Teams through the Bot Connector REST API.
 *
 *   TOKEN   client credentials for the bot's app registration:
 *           POST https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token
 *             grant_type=client_credentials, client_id=TEAMS_BOT_APP_ID,
 *             client_secret=TEAMS_BOT_APP_SECRET,
 *             scope=https://api.botframework.com/.default
 *           <tenant> = TEAMS_BOT_TENANT_ID for a single-tenant bot, else
 *           "botframework.com" (multi-tenant). Cached until 5 minutes before
 *           it expires; concurrent callers share one request.
 *   REPLY   POST {serviceUrl}/v3/conversations/{conversationId}/activities/{replyToId}
 *           — a reply to the activity keeps the answer in its channel thread.
 *   UPDATE  PUT  {serviceUrl}/v3/conversations/{conversationId}/activities/{activityId}
 *           — replaces an offer card once someone decided.
 *
 * The bearer token is sent ONLY to a serviceUrl that came from an
 * authenticated activity (its token's serviceUrl claim matched) AND is https on
 * a Microsoft Bot Connector host (isAllowedServiceUrl) — defence in depth, so
 * a bad route can never carry our token elsewhere.
 *
 * Text is sent as markdown with <, > and & escaped: a model answer cannot open
 * an <at> mention or inject markup. `fetch` is resolved at call time
 * (injectable for tests).
 */

import logger from '../../../../utils/logger';
import { teamsBotConfig } from '../channel-config';
import type { ChannelReplyRoute } from '../channel-events';

type TeamsRoute = Extract<ChannelReplyRoute, { provider: 'teams' }>;

export const BOT_FRAMEWORK_SCOPE = 'https://api.botframework.com/.default';
const TOKEN_EARLY_MS = 5 * 60_000;
/** Teams accepts ~28 KB per message; keep well under. */
export const TEAMS_TEXT_MAX = 12_000;

export interface TeamsConnectorDeps {
  fetch?: typeof fetch;
  now?: () => number;
}
let deps: TeamsConnectorDeps = {};
/** Tests only (null restores the defaults and drops the cached token). */
export function __setTeamsConnectorDepsForTests(d: TeamsConnectorDeps | null): void {
  deps = d ?? {};
  cached = null;
  inflight = null;
}
const doFetch: typeof fetch = (input: any, init?: any) => (deps.fetch ?? globalThis.fetch)(input, init);
const now = () => (deps.now ? deps.now() : Date.now());

let cached: { token: string; expiresAt: number } | null = null;
let inflight: Promise<string | null> | null = null;

/** Only Microsoft's Bot Connector hosts receive our bearer token. Pure. */
export function isAllowedServiceUrl(raw: unknown): boolean {
  try {
    const u = new URL(String(raw ?? ''));
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    return h === 'smba.trafficmanager.net' || h.endsWith('.trafficmanager.net') || h.endsWith('.botframework.com')
      || h.endsWith('.botframework.us') || h.endsWith('.botframework.azure.us') || h.endsWith('.teams.microsoft.com');
  } catch {
    return false;
  }
}

/** The token endpoint for this bot. Pure. */
export function teamsTokenUrl(tenantId: string | null): string {
  return `https://login.microsoftonline.com/${tenantId ?? 'botframework.com'}/oauth2/v2.0/token`;
}

/** A Bot Connector access token (cached), or null when unconfigured / refused. */
export async function teamsBotToken(): Promise<string | null> {
  if (cached && cached.expiresAt - TOKEN_EARLY_MS > now()) return cached.token;
  if (inflight) return inflight;
  const cfg = teamsBotConfig();
  if (cfg.missing.length) return null;
  inflight = (async () => {
    try {
      const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.appId, client_secret: cfg.appSecret, scope: BOT_FRAMEWORK_SCOPE });
      const res = await doFetch(teamsTokenUrl(cfg.tenantId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        logger.warn(`channel-agents teams: token request refused (${res.status})`);
        return null;
      }
      const j: any = await res.json();
      const token = typeof j?.access_token === 'string' ? j.access_token : '';
      const ttl = Number(j?.expires_in);
      if (!token) return null;
      cached = { token, expiresAt: now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 3600) * 1000 };
      return token;
    } catch (err: any) {
      logger.warn(`channel-agents teams: token request failed: ${err?.message ?? err}`);
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Escape what Teams treats as markup. Pure. */
export function escapeTeamsText(text: string): string {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function base(serviceUrl: string): string {
  return serviceUrl.replace(/\/+$/, '');
}

/** The reply request a route + body produce (exported for the shape test). Pure. */
export function teamsReplyRequest(route: TeamsRoute, activity: Record<string, unknown>): { url: string; body: Record<string, unknown> } {
  return {
    url: `${base(route.serviceUrl)}/v3/conversations/${encodeURIComponent(route.conversationId)}/activities/${encodeURIComponent(route.replyToId)}`,
    body: { type: 'message', replyToId: route.replyToId, ...activity },
  };
}

async function send(method: 'POST' | 'PUT', url: string, body: Record<string, unknown>): Promise<{ ok: boolean; id?: string }> {
  const token = await teamsBotToken();
  if (!token) return { ok: false };
  try {
    const res = await doFetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      logger.warn(`channel-agents teams: ${method} activity refused (${res.status})`);
      return { ok: false };
    }
    let id: string | undefined;
    try { const j: any = await res.json(); if (typeof j?.id === 'string') id = j.id; } catch { /* empty body */ }
    return { ok: true, ...(id ? { id } : {}) };
  } catch (err: any) {
    logger.warn(`channel-agents teams: ${method} activity failed: ${err?.message ?? err}`);
    return { ok: false };
  }
}

/** Reply in the route's thread with text (escaped) or an Adaptive Card. Returns the new activity id ('' when Teams gave none), or null. */
export async function teamsReply(route: TeamsRoute, content: { text: string } | { card: Record<string, unknown>; summary: string }): Promise<string | null> {
  if (!isAllowedServiceUrl(route.serviceUrl)) {
    logger.warn('channel-agents teams: refused to send to a serviceUrl outside the Bot Connector hosts');
    return null;
  }
  const activity = 'text' in content
    ? { text: escapeTeamsText(content.text).slice(0, TEAMS_TEXT_MAX), textFormat: 'markdown' }
    : { summary: content.summary.slice(0, 200), attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: content.card }] };
  const req = teamsReplyRequest(route, activity);
  const r = await send('POST', req.url, req.body);
  return r.ok ? (r.id ?? '') : null;
}

/** Replace an activity (an offer card) with plain text. Best-effort. */
export async function teamsUpdateActivity(route: { serviceUrl: string; conversationId: string }, activityId: string, text: string): Promise<boolean> {
  if (!activityId || !isAllowedServiceUrl(route.serviceUrl)) return false;
  const url = `${base(route.serviceUrl)}/v3/conversations/${encodeURIComponent(route.conversationId)}/activities/${encodeURIComponent(activityId)}`;
  return (await send('PUT', url, { type: 'message', id: activityId, text: escapeTeamsText(text).slice(0, TEAMS_TEXT_MAX), textFormat: 'markdown', attachments: [] })).ok;
}

// ── Offer card ───────────────────────────────────────────────────────────────

/** The Adaptive Card an offer posts (Action.Submit → a message activity with `value`). `line` is already gated. Pure. */
export function teamsOfferCard(input: { offerId: string; line: string; task: string; agentName: string }): Record<string, unknown> {
  return {
    type: 'AdaptiveCard',
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    version: '1.4',
    body: [
      { type: 'TextBlock', text: input.line.slice(0, 1_000), wrap: true },
      { type: 'TextBlock', text: `Only ${input.agentName.slice(0, 80)}'s owner, or people they chose, can hand it this.`, wrap: true, isSubtle: true, size: 'Small' },
    ],
    actions: [
      { type: 'Action.Submit', title: 'Take it', data: { digbyOffer: input.offerId, decision: 'accept', task: input.task } },
      { type: 'Action.Submit', title: 'Not now', data: { digbyOffer: input.offerId, decision: 'decline' } },
    ],
  };
}
