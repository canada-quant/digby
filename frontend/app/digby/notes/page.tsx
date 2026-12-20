'use client';

/**
 * Notes (CHAT-15) — the page behind the sidebar's "Notes" entry (clean URL
 * /notes, proxy.ts APP_SUB_PATHS). A list with search and filters beside a
 * markdown editor with preview, autosave, revision history and attach-to-chat.
 * ?note=<id> opens a note; ?new=1 starts a new one. A Digby Kids account sees
 * a plain "not available" note (every notes route refuses child accounts).
 */

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { authApi } from '@/lib/auth';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { Spinner } from '@/components/ui/spinner';
import { PageBackButton } from '@/components/ui/page-back-button';
import { useT } from '@/lib/i18n/client';
import { NotesView } from './NotesView';

export default function NotesPage() {
  const router = useRouter();
  const t = useT('notes');
  const [user, setUser] = useState<{ isChild?: boolean } | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    authApi.getCurrentUser()
      .then((u) => { setUser(u as { isChild?: boolean }); setLoading(false); })
      .catch((err) => {
        // Bounce only on a definitive 401 (refresh already failed); a blip keeps the page.
        if (isDefinitiveAuthFailure(err)) router.push('/login');
        else { console.warn('getCurrentUser failed (non-auth) — staying put', err); setLoading(false); }
      });
  }, [router]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Spinner className="size-6 text-brand-accent" />
      </div>
    );
  }

  return (
    // fixed inset-0 + app-viewport vars — the chat-shell idiom (the Account / Agents pages' shell).
    <div className="fixed inset-0 flex flex-col bg-background overflow-hidden" style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}>
      <div className="shrink-0 border-b border-line bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 z-10" style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3">
          <PageBackButton onClick={() => router.push('/')} label={t('backToChats')} />
          <h1 className="truncate text-base font-semibold">{t('title')}</h1>
        </div>
      </div>
      <div id="main" tabIndex={-1} className="flex min-h-0 flex-1 outline-none">
        {user?.isChild ? (
          <p className="w-full py-16 text-center text-[13px] text-ink-3" data-notes-kid>{t('kidUnavailable')}</p>
        ) : (
          <NotesView />
        )}
      </div>
    </div>
  );
}
