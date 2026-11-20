/**
 * SUP-3 — the short-lived coordination state of the teammate pipeline, in the
 * shared Redis (both colours and the worker see one state):
 *
 *   THREAD CLAIM   chagent:claim:<provider:workspace:channel:thread> →
 *                  { agentId, replied, followTurns }. One agent per external
 *                  thread: only the claimant answers its messages. Set when an
 *                  agent is mentioned (a named mention overwrites it), when a
 *                  watch reply or an accepted offer starts, or when work is
 *                  handed to another agent. `replied` turns on when the
 *                  agent's answer is posted — only then are un-mentioned
 *                  follow-ups taken. The TTL is the QUIET PERIOD
 *                  (CHANNEL_LIMITS.followQuietMinutes), refreshed by each
 *                  reply: a thread that goes quiet is no longer followed.
 *                  `followTurns` caps how many follow-up turns a thread takes
 *                  before someone names the agent again.
 *   WATCH BUDGET   chagent:watch:<channel> — replies + offers one watched
 *                  channel may get per hour (all agents together).
 *   TRIAGE BUDGET  chagent:triage:<channel> — utility-model triage calls per
 *                  10 minutes.
 *   OFFERS         chagent:offer:<id> → the offer's ids (never message text)
 *                  and chagent:offer:<id>:decided (SET NX — one decision).
 *
 * FAILURE POSTURE (silence beats spam): a Redis error reads as "no claim" (no
 * follow-up is taken; a mention still works), "budget spent" (no watch reply,
 * no triage) and "no offer" (the button answers that it expired).
 */

import redisClient from '../../../config/redis';
import { CHANNEL_LIMITS } from './channel-binding';
import type { ChannelReplyRoute } from './channel-events';

export interface ThreadClaim {
  agentId: string;
  replied: boolean;
  followTurns: number;
}

const claimKey = (k: string) => `chagent:claim:${k}`;
const QUIET_SECS = CHANNEL_LIMITS.followQuietMinutes * 60;

function parseClaim(raw: unknown): ThreadClaim | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const v = JSON.parse(raw);
    if (typeof v?.agentId !== 'string' || !v.agentId) return null;
    return { agentId: v.agentId, replied: v.replied === true, followTurns: Number.isFinite(v.followTurns) ? Math.max(0, Math.floor(v.followTurns)) : 0 };
  } catch {
    return null;
  }
}

export async function getThreadClaim(key: string): Promise<ThreadClaim | null> {
  try {
    return parseClaim(await redisClient.get(claimKey(key)));
  } catch {
    return null;
  }
}

/** Claim (or re-claim) a thread for an agent; a fresh claim starts unreplied with no follow turns. */
export async function claimThread(key: string, agentId: string, opts: { keepReplied?: boolean } = {}): Promise<void> {
  try {
    const prev = opts.keepReplied ? await getThreadClaim(key) : null;
    const claim: ThreadClaim = { agentId, replied: prev?.agentId === agentId ? prev.replied : false, followTurns: 0 };
    await redisClient.set(claimKey(key), JSON.stringify(claim), { EX: QUIET_SECS });
  } catch { /* fail-open for the claim write: the next mention claims again */ }
}

/** The claimant's answer was posted: follow-ups are now taken, and the quiet period restarts. */
export async function markThreadReplied(key: string, agentId: string): Promise<void> {
  try {
    const prev = await getThreadClaim(key);
    // Another agent took the thread meanwhile (a named mention): leave its claim alone.
    if (prev && prev.agentId !== agentId) return;
    const claim: ThreadClaim = { agentId, replied: true, followTurns: prev?.followTurns ?? 0 };
    await redisClient.set(claimKey(key), JSON.stringify(claim), { EX: QUIET_SECS });
  } catch { /* best-effort */ }
}

/** Count one follow-up turn against the thread's cap. */
export async function countFollowTurn(key: string, claim: ThreadClaim): Promise<void> {
  try {
    await redisClient.set(claimKey(key), JSON.stringify({ ...claim, followTurns: claim.followTurns + 1 }), { EX: QUIET_SECS });
  } catch { /* best-effort */ }
}

async function takeWindowSlot(key: string, max: number, windowSecs: number): Promise<boolean> {
  try {
    const n = Number(await redisClient.incr(key));
    if (n === 1) await redisClient.expire(key, windowSecs);
    return n <= max;
  } catch {
    return false; // fail CLOSED: silence beats spam
  }
}

/** One watch reply / offer in this channel's hourly budget. */
export function takeWatchSlot(channel: string, max = CHANNEL_LIMITS.watchRepliesPerHour): Promise<boolean> {
  return takeWindowSlot(`chagent:watch:${channel}`, max, 3600);
}

/** One triage call in this channel's 10-minute budget. */
export function takeTriageSlot(channel: string, max = CHANNEL_LIMITS.triagePerTenMinutes): Promise<boolean> {
  return takeWindowSlot(`chagent:triage:${channel}`, max, 600);
}

/**
 * One message in a sender's budget (the AGT-2 per-sender limit, 20 per 10
 * minutes, applied to mentions and follow-ups). Fails OPEN like AGT-2's — the
 * per-chat queue cap and the per-IP webhook limit still bind.
 */
export async function takeChannelSenderSlot(provider: string, workspaceId: string, senderId: string, max = 20): Promise<boolean> {
  try {
    const k = `chagent:sender:${provider}:${workspaceId}:${senderId}`;
    const n = Number(await redisClient.incr(k));
    if (n === 1) await redisClient.expire(k, 600);
    return n <= max;
  } catch {
    return true;
  }
}

// ── Offers ───────────────────────────────────────────────────────────────────

export interface StoredOffer {
  id: string;
  agentId: string;
  ownerId: string;
  bindingId: string;
  provider: 'slack' | 'teams';
  workspaceId: string;
  channelId: string;
  threadKey: string;
  /** The offered message's id (Slack ts / Teams activity id). */
  messageId: string;
  /** Where the accepted work's answer goes (ids only). */
  route: ChannelReplyRoute;
  createdAt: string;
}

const OFFER_SECS = CHANNEL_LIMITS.offerTtlHours * 3600;
const offerKey = (id: string) => `chagent:offer:${id}`;

export async function storeOffer(offer: StoredOffer): Promise<boolean> {
  try {
    return (await redisClient.set(offerKey(offer.id), JSON.stringify(offer), { EX: OFFER_SECS })) === 'OK';
  } catch {
    return false;
  }
}

export async function loadOffer(id: string): Promise<StoredOffer | null> {
  if (!/^[0-9a-f-]{8,40}$/.test(String(id ?? ''))) return null;
  try {
    const raw = await redisClient.get(offerKey(id));
    if (!raw) return null;
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && v.id === id ? (v as StoredOffer) : null;
  } catch {
    return null;
  }
}

/** Record the ONE decision on an offer. false = it was already decided (or Redis failed). */
export async function decideOffer(id: string, decision: 'accepted' | 'declined'): Promise<boolean> {
  try {
    return (await redisClient.set(`${offerKey(id)}:decided`, decision, { NX: true, EX: OFFER_SECS })) === 'OK';
  } catch {
    return false;
  }
}
