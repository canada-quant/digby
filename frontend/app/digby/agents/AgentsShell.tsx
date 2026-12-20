'use client';

/**
 * The Agents area's page shell (SUP-2): the fixed full-height frame the
 * Account and Assistants screens use, a header with the back button and
 * title, an optional tab strip, and the scrolling body. It also resolves the
 * signed-in user: a guest is sent to sign in, and a Digby Kids account sees a
 * plain "not available" note (every Agents route refuses child accounts).
 */

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { authApi } from '@/lib/auth';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { Spinner } from '@/components/ui/spinner';
import { PageBackButton } from '@/components/ui/page-back-button';

export function AgentsShell({ title, back, tabs, children }: {
  title: string;
  back: { href: string; label: string };
  tabs?: React.ReactNode;
  children: React.ReactNode;
}) {
  const router = useRouter();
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
    // fixed inset-0 + app-viewport vars — the chat-shell idiom (the Account page's shell).
    <div className="fixed inset-0 flex flex-col bg-background overflow-hidden" style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}>
      <div className="shrink-0 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 z-10" style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <div className="max-w-5xl mx-auto px-4 py-3 flex items-center gap-3">
          <PageBackButton onClick={() => router.push(back.href)} label={back.label} />
          <h1 className="text-base font-semibold truncate">{title}</h1>
        </div>
        {tabs && !user?.isChild && <div className="max-w-5xl mx-auto px-4">{tabs}</div>}
      </div>
      <div id="main" tabIndex={-1} className="flex-1 overflow-y-auto overscroll-y-contain outline-none">
        <div className="max-w-5xl mx-auto w-full px-4 py-6" style={{ paddingBottom: 'calc(1.5rem + env(safe-area-inset-bottom, 0px))' }}>
          {user?.isChild ? (
            <p className="py-16 text-center text-[13px] text-ink-3" data-agents-kid>Agents aren&apos;t available on a child account.</p>
          ) : children}
        </div>
      </div>
    </div>
  );
}
