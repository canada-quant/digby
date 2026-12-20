/**
 * AGT-4 — "Sign in to example.com as j•••@…?" — consent before a saved login
 * is reused, through the EXISTING pending-confirmations machinery.
 *
 * Every reuse of a saved login is a staged action in `pending_confirmations`
 * with the stable category id `browser.saved_login_reuse` as its `tool`. So the
 * card shows up wherever staged actions already do (the in-chat card, the
 * sidebar rail, browser push), and the decision is recorded on the row:
 *
 *   Allow once            → status 'consumed', result { decision: 'once' }
 *   Always for this site  → status 'consumed', result { decision: 'always' }
 *   Don't use             → status 'cancelled', result { decision: 'deny' }
 *   (no answer in time)   → status 'cancelled', result { decision: 'timeout' }
 *
 * The browser run waits on the row (a DB poll — the answer may land on any web
 * instance while the run lives on another). A plain Confirm from the sidebar
 * rail means "Allow once" (confirmations.controller); Cancel means "Don't use".
 *
 * STANDING APPROVALS ("Always for this site") are the consumed rows
 * themselves: `hasStandingApproval` looks for one bound to the saved login's id,
 * so deleting the login (or "Ask every time" in Account → Saved logins) ends it.
 * Nothing in pending-confirmations.ts was changed for this.
 *
 * SUP-1 APPROVAL RULES COME FIRST (credential-flow.ts savedLoginReuseDecision).
 * The approval category is `saved_logins` (action-rules/action-categories.ts;
 * this id is its tool, SAVED_LOGIN_REUSE_TOOL), built-in `ask`. A rule, an
 * admin floor or an agent rule decides before any standing approval is read:
 *   allow    → sign in without a card (also on scheduled / automatic runs);
 *   ask      → a card every time, even where "Always for this site" exists;
 *   handoff  → never use the saved login; the person signs in themselves
 *              through the in-app takeover.
 * With no rule, a person's turn keeps today's behaviour (a standing approval
 * skips the card) and an unattended run always gets the card: a per-site
 * "Always" never reaches a run nobody is watching.
 */

import { maskUsername } from './credential-scrub';
import { originHost } from './saved-logins.service';

/** The stable action category for approval rules (SUP-1) and the card. */
export const SAVED_LOGIN_REUSE_CATEGORY = 'browser.saved_login_reuse';

export type SavedLoginDecision = 'once' | 'always' | 'deny';

export function isSavedLoginReuseConfirmation(tool: string | null | undefined): boolean {
  return tool === SAVED_LOGIN_REUSE_CATEGORY;
}

/** How long a run waits for the card to be answered before treating it as "Don't use". */
export const SAVED_LOGIN_CONFIRM_TIMEOUT_MS = 3 * 60_000;
const POLL_MS = 1000;

type Prisma = typeof import('../../../config/database').default;
let _db: Prisma | null = null;
async function db(): Promise<Prisma> {
  if (!_db) _db = (await import('../../../config/database')).default;
  return _db;
}
async function pending() {
  return import('../../digby/platform/pending-confirmations');
}

/** The card's one-line question. Pure. */
export function savedLoginSummary(origin: string, username: string): string {
  return `Sign in to ${originHost(origin)} as ${maskUsername(username)}?`;
}

/**
 * Has the user said "Always for this site" for THIS saved login (and not
 * revoked it)? Fail-closed: a read error means "ask".
 */
export async function hasStandingApproval(userId: string, savedLoginId: string): Promise<boolean> {
  try {
    const rows = await (await db()).pendingConfirmation.findMany({
      where: {
        userId,
        tool: SAVED_LOGIN_REUSE_CATEGORY,
        status: 'consumed',
        args: { path: ['savedLoginId'], equals: savedLoginId },
        result: { path: ['decision'], equals: 'always' },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    return rows.some((r: any) => r?.result?.revoked !== true);
  } catch {
    return false;
  }
}

/** Saved-login ids among `ids` that carry a live "Always for this site". */
export async function standingApprovalIds(userId: string, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ids.length) return out;
  try {
    const rows = await (await db()).pendingConfirmation.findMany({
      where: { userId, tool: SAVED_LOGIN_REUSE_CATEGORY, status: 'consumed', result: { path: ['decision'], equals: 'always' } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const wanted = new Set(ids);
    for (const r of rows as any[]) {
      const id = r?.args?.savedLoginId;
      if (typeof id === 'string' && wanted.has(id) && r?.result?.revoked !== true) out.add(id);
    }
  } catch { /* fail closed: no badge */ }
  return out;
}

/** "Ask every time": revoke every standing approval for one saved login. */
export async function revokeStandingApprovals(userId: string, savedLoginId: string): Promise<number> {
  const rows = await (await db()).pendingConfirmation.findMany({
    where: {
      userId,
      tool: SAVED_LOGIN_REUSE_CATEGORY,
      status: 'consumed',
      args: { path: ['savedLoginId'], equals: savedLoginId },
      result: { path: ['decision'], equals: 'always' },
    },
    take: 50,
  });
  const { recordConfirmationResult } = await pending();
  let n = 0;
  for (const r of rows as any[]) {
    if (r?.result?.revoked === true) continue;
    await recordConfirmationResult(r.id, { ...(r.result || {}), revoked: true, revokedAt: new Date().toISOString() });
    n++;
  }
  return n;
}

/**
 * Stage the confirm card. The args never carry the username in full or any
 * secret. `triggeredBy` = the SUP-1 rule that made it ask (shown on the card);
 * `machine` = an unattended run staged it (informational, like every card).
 */
export async function stageSavedLoginConfirmation(input: {
  userId: string;
  chatId: string;
  runId: string;
  savedLoginId: string;
  origin: string;
  username: string;
  triggeredBy?: string;
  machine?: boolean;
}): Promise<{ confirmationId: string; summary: string }> {
  const summary = savedLoginSummary(input.origin, input.username);
  const { registerPendingConfirmation } = await pending();
  const r = await registerPendingConfirmation({
    sessionId: input.chatId,
    userId: input.userId,
    tool: SAVED_LOGIN_REUSE_CATEGORY,
    args: {
      category: SAVED_LOGIN_REUSE_CATEGORY,
      runId: input.runId,
      savedLoginId: input.savedLoginId,
      origin: input.origin,
      maskedUsername: maskUsername(input.username),
    },
    summary,
    origin: input.machine === true ? 'machine' : 'user',
    ...(input.triggeredBy ? { triggeredBy: input.triggeredBy } : {}),
  });
  return { confirmationId: r.confirmationId, summary };
}

/**
 * Wait for the card's answer. Resolves 'timeout' (and closes the card as
 * cancelled) when nobody answers in `timeoutMs`.
 */
export async function awaitSavedLoginDecision(
  confirmationId: string,
  opts: { timeoutMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<SavedLoginDecision | 'timeout'> {
  const { getPendingConfirmation, resolvePendingConfirmation } = await pending();
  const timeoutMs = opts.timeoutMs ?? SAVED_LOGIN_CONFIRM_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? POLL_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = Date.now() + timeoutMs;
  for (;;) {
    const row: any = await getPendingConfirmation(confirmationId).catch(() => null);
    if (row && row.status !== 'pending') {
      if (row.status === 'consumed') return row.result?.decision === 'always' ? 'always' : 'once';
      return 'deny';
    }
    if (!row) return 'deny';
    if (Date.now() >= until) {
      const flipped = await resolvePendingConfirmation(confirmationId, 'cancelled', { decision: 'timeout' }).catch(() => false);
      if (flipped) return 'timeout';
      continue; // answered in the same instant — read it on the next pass
    }
    await sleep(pollMs);
  }
}

/**
 * The in-chat card's three buttons (and the sidebar Confirm, as "once").
 * Ownership: the row must be the caller's and of this category.
 */
export async function resolveSavedLoginConfirmation(input: {
  id: string;
  userId: string;
  decision: SavedLoginDecision;
}): Promise<{ ok: true } | { ok: false; error: 'not_found' | 'already_resolved' }> {
  const { getPendingConfirmation, resolvePendingConfirmation } = await pending();
  const row: any = await getPendingConfirmation(input.id);
  if (!row || row.userId !== input.userId || !isSavedLoginReuseConfirmation(row.tool)) return { ok: false, error: 'not_found' };
  const flipped = input.decision === 'deny'
    ? await resolvePendingConfirmation(input.id, 'cancelled', { decision: 'deny' })
    : await resolvePendingConfirmation(input.id, 'consumed', { decision: input.decision });
  return flipped ? { ok: true } : { ok: false, error: 'already_resolved' };
}
