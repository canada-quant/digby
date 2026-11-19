/**
 * AGT-1 — the ONE call every Web Push trigger uses.
 *
 * Fire-and-forget: returns immediately, never throws, never awaits the
 * network. The service is loaded with a dynamic import so the hot paths that
 * call this (the agent loop, the platform-tools staging path, owner
 * questions, the chat run finish) keep config/database out of their
 * import-time graph — the same reason pending-confirmations.ts loads prisma
 * lazily.
 */

import type { WebPushEvent } from './web-push.service';

export function notifyWebPushLazy(userId: string | null | undefined, event: WebPushEvent): void {
  if (!userId || typeof userId !== 'string') return;
  void import('./web-push.service')
    .then((m) => m.notifyWebPush(userId, event))
    .catch(() => { /* push is best-effort; notifyWebPush logs its own failures */ });
}
