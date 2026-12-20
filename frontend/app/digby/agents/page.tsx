'use client';

/**
 * /agents — RETIRED (F1, owner 2026-11-22: "everything is a chat"). There is no
 * Agents screen any more: what an agent was is now a chat whose settings
 * (Let others reach this chat, Watch my inbox & calendar, Share with my team,
 * Background) live in the chat's side panel → Settings. Old links land on the
 * chats home. The clean URL stays routed (proxy.ts APP_SUB_PATHS) so stored
 * links and bookmarks keep resolving.
 */

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Spinner } from '@/components/ui/spinner';

export default function AgentsRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace('/');
  }, [router]);
  return (
    <div className="flex h-dvh items-center justify-center" data-testid="agents-redirect">
      <Spinner />
    </div>
  );
}
