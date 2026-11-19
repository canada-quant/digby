'use client';

/**
 * Assistants (CHAT-11) — the page behind the sidebar's "Assistants" entry
 * (clean URL /assistants, proxy.ts APP_SUB_PATHS). Tabs: My assistants,
 * Shared with me and the org Gallery. A Digby Kids account gets only
 * "Shared with me" (assistants its parent or an admin shared) and can start
 * chats from it; it never creates, shares or browses the gallery.
 */

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Bot, Globe2, Users } from 'lucide-react';
import { authApi } from '@/lib/auth';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { Spinner } from '@/components/ui/spinner';
import { PageBackButton } from '@/components/ui/page-back-button';
import { ScrollableTabBar, type ScrollableTab } from '@/components/ui/scrollable-tab-bar';
import { AssistantsView, type AssistantsTab } from './AssistantsView';

const ADULT_TABS: ScrollableTab<AssistantsTab>[] = [
  { id: 'mine', label: 'My assistants', icon: Bot },
  { id: 'shared', label: 'Shared with me', icon: Users },
  { id: 'gallery', label: 'Gallery', icon: Globe2 },
];
const KID_TABS: ScrollableTab<AssistantsTab>[] = [{ id: 'shared', label: 'Shared with me', icon: Users }];

export default function AssistantsPage() {
  const router = useRouter();
  const [user, setUser] = useState<{ email: string; role: string; isChild?: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<AssistantsTab>(() => {
    if (typeof window !== 'undefined') {
      const t = new URLSearchParams(window.location.search).get('tab');
      if (t === 'mine' || t === 'shared' || t === 'gallery') return t;
    }
    return 'mine';
  });

  useEffect(() => {
    authApi.getCurrentUser()
      .then((u) => {
        setUser(u as typeof user);
        if ((u as { isChild?: boolean })?.isChild) setTab('shared');
        setLoading(false);
      })
      .catch((err) => {
        // Bounce only on a definitive 401 (refresh already failed); a blip keeps the page.
        if (isDefinitiveAuthFailure(err)) router.push('/login');
        else console.warn('getCurrentUser failed (non-auth) — staying put', err);
      });
  }, [router]);

  const onOpenChat = useCallback((chatId: string) => {
    router.push(`/?chatId=${encodeURIComponent(chatId)}`);
  }, [router]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Spinner className="size-6 text-brand-accent" />
      </div>
    );
  }

  const isKid = !!user?.isChild;
  const tabs = isKid ? KID_TABS : ADULT_TABS;

  return (
    // fixed inset-0 + app-viewport vars — the chat-shell idiom (the Account page's shell).
    <div className="fixed inset-0 flex flex-col bg-background overflow-hidden" style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}>
      <div className="shrink-0 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 z-10" style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <div className="max-w-5xl mx-auto px-4 py-3 flex items-center gap-3">
          <PageBackButton onClick={() => router.push('/')} label="Back to chats" />
          <h1 className="text-base font-semibold">Assistants</h1>
        </div>
        <div className="max-w-5xl mx-auto px-4">
          <ScrollableTabBar ariaLabel="Assistant lists" value={tab} onChange={setTab} tabs={tabs} />
        </div>
      </div>
      <div id="main" tabIndex={-1} className="flex-1 overflow-y-auto overscroll-y-contain outline-none">
        <div className="max-w-5xl mx-auto w-full px-4 py-6" data-editing={editing || undefined}>
          <AssistantsView tab={tab} isKid={isKid} onOpenChat={onOpenChat} onEditingChange={setEditing} />
        </div>
      </div>
    </div>
  );
}
