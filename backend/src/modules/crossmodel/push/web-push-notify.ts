/**
 * AGT-1 — the ONE call every Web Push trigger uses.
 *
 * Fire-and-forget: returns immediately, never throws, never awaits the
 * network. The service is loaded with a dynamic import so the hot paths that
 * call this (the agent loop, the platform-tools staging path, owner
 * questions, the chat run finish) keep config/database out of their
 * import-time graph — the same reason pending-confirmations.ts loads prisma
 * lazily.
 *
 * SUP-8: the same seam wakes the phone. An approval or a question also goes to
 * the mobile app (push/mobile-push.ts — per-agent preferences, quiet hours, a
 * counts-only payload). run_finished is NOT forwarded: chat-agent.service.ts
 * already sends the mobile run-finished push itself (pushToUserDevices), and
 * chat invites have no mobile surface yet.
 */

import type { WebPushEvent } from './web-push.service';

/** The web-push kinds the mobile app also hears about, and the mobile kind each becomes. */
const MOBILE_KIND = { approval: 'approval', question: 'decision' } as const;

export function notifyWebPushLazy(userId: string | null | undefined, event: WebPushEvent): void {
  if (!userId || typeof userId !== 'string') return;
  void import('./web-push.service')
    .then((m) => m.notifyWebPush(userId, event))
    .catch(() => { /* push is best-effort; notifyWebPush logs its own failures */ });
  const mobileKind = MOBILE_KIND[event?.kind as keyof typeof MOBILE_KIND];
  if (mobileKind) {
    void import('./mobile-push')
      .then((m) => m.notifyMobilePush(userId, { kind: mobileKind, chatId: event.chatId ?? null }))
      .catch(() => { /* best-effort, like the browser push */ });
  }
}
