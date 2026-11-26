'use client';

/**
 * /agents/<id> — RETIRED (F1, owner 2026-11-22: "everything is a chat"). An
 * agent is now its home chat: this link opens the caller's conversation with
 * it (the owner's home chat; a teammate's own thread — POST
 * /named-agents/:id/thread, the same read-time access check as before) with the
 * side panel's Settings tab open. Anything else (no access, a deleted one)
 * lands on the chats home.
 */

import { useEffect } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Spinner } from '@/components/ui/spinner';
import { namedAgentsApi } from '@/lib/api/named-agents';
import { chatSettingsHref } from '@/lib/chat-capabilities';

export default function AgentRedirect() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = typeof params?.id === 'string' ? params.id : '';
  useEffect(() => {
    let alive = true;
    if (!id) {
      router.replace('/');
      return;
    }
    namedAgentsApi.openThread(id)
      .then(({ chatId }) => { if (alive) router.replace(chatId ? chatSettingsHref(chatId) : '/'); })
      .catch(() => { if (alive) router.replace('/'); });
    return () => { alive = false; };
  }, [id, router]);
  return (
    <div className="flex h-dvh items-center justify-center" data-testid="agent-redirect">
      <Spinner />
    </div>
  );
}
