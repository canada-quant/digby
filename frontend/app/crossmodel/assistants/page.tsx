'use client';

/**
 * /assistants — RETIRED (F1, owner 2026-11-22: "everything is a chat"). An
 * assistant is now a TEMPLATE: you start a new chat from one ("Start from a
 * template" under New chat and the home composer) and save or share one from a
 * chat's side panel → Settings. Old links land on the template picker. The
 * clean URL stays routed (proxy.ts APP_SUB_PATHS) so stored links keep
 * resolving.
 */

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Spinner } from '@/components/ui/spinner';
import { TEMPLATES_HREF } from '@/lib/chat-capabilities';

export default function AssistantsRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace(TEMPLATES_HREF);
  }, [router]);
  return (
    <div className="flex h-dvh items-center justify-center" data-testid="assistants-redirect">
      <Spinner />
    </div>
  );
}
