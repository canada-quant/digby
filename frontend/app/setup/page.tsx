'use client';

/**
 * /setup — Dedicated full-screen self-hosted Setup Wizard theater.
 *
 * Anyone unpacking Digby can visit `/setup` (or click "Launch Setup Wizard"
 * from the first-run home banner or Account → Admin → Setup) to connect AI
 * models, auto-assign seats, enable web search, provision workspace services,
 * and live-verify the instance with smooth step transitions.
 */

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import NextLink from 'next/link';
import { ArrowLeft, Loader2, ShieldAlert } from 'lucide-react';
import { authApi, type User } from '@/lib/auth';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { instanceSetupApi, type InstanceSetup } from '@/lib/api/crossmodel';
import { Button } from '@/components/ui/button';
import SetupWizard from '@/app/crossmodel/components/SetupWizard';

export default function SetupPage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [setup, setSetup] = useState<InstanceSetup | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const me = await authApi.getCurrentUser();
        if (!active) return;
        setUser(me);
        const s = await instanceSetupApi.get().catch(() => null);
        if (active) setSetup(s);
      } catch (err) {
        if (isDefinitiveAuthFailure(err)) {
          router.push('/login');
          return;
        }
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [router]);

  const isAdmin = Boolean(setup?.viewer.admin || user?.role === 'ADMIN');

  return (
    <div className="min-h-screen bg-bg text-ink">
      {/* Subtle top chrome */}
      <header className="border-b border-line bg-raised/80 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between px-4 sm:px-6">
          <NextLink
            href="/crossmodel"
            className="inline-flex items-center gap-2 text-sm font-semibold tracking-tight text-ink hover:opacity-85"
          >
            <span>Digby</span>
            <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[10px] font-medium text-ink-3">
              Setup
            </span>
          </NextLink>

          <Button variant="ghost" size="sm" asChild className="gap-1.5 text-xs text-ink-2">
            <NextLink href="/crossmodel">
              <ArrowLeft className="size-3.5" aria-hidden />
              Back to Digby
            </NextLink>
          </Button>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-8 sm:px-6 sm:py-12">
        {loading ? (
          <div className="mx-auto flex max-w-md items-center justify-center gap-2.5 rounded-2xl border border-line bg-raised p-8 text-sm text-ink-3">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Loading your instance configuration…
          </div>
        ) : !isAdmin ? (
          <div className="mx-auto max-w-lg rounded-2xl border border-line bg-raised p-8 text-center space-y-3">
            <div className="mx-auto flex size-11 items-center justify-center rounded-xl border border-line bg-surface text-ink-2">
              <ShieldAlert className="size-5" aria-hidden />
            </div>
            <h1 className="text-lg font-semibold text-ink">Administrator access required</h1>
            <p className="text-sm text-ink-2">
              Only an instance administrator can run the self-hosted Setup Wizard. Sign in with your admin account or
              ask your administrator to finish setup.
            </p>
            <div className="pt-2">
              <Button asChild>
                <NextLink href="/crossmodel">Return to Digby</NextLink>
              </Button>
            </div>
          </div>
        ) : (
          <SetupWizard mode="page" initialSetup={setup} />
        )}
      </main>
    </div>
  );
}
