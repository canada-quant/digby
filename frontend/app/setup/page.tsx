'use client';

/**
 * /setup — Dedicated full-screen self-hosted Setup Wizard theater.
 *
 * Uses a viewport-pinned flex shell (`fixed inset-0 flex flex-col overflow-hidden`)
 * with an independent scrollable `<main>` (`flex-1 min-h-0 overflow-y-auto`)
 * because `globals.css` disables body scroll app-wide.
 *
 * When a freshly unpacked self-hosted instance has ZERO administrators yet,
 * signed-in non-admin users see a guided one-time Setup Code claim card right
 * here so they can become Administrator and enter the Setup Wizard immediately
 * without restarting containers or editing `.env`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import NextLink from 'next/link';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  KeyRound,
  Loader2,
  ShieldAlert,
  Terminal,
} from 'lucide-react';
import { authApi, type User } from '@/lib/auth';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { instanceSetupApi, type InstanceSetup } from '@/lib/api/digby';
import { copyTextToClipboard } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import SetupWizard from '@/app/digby/components/SetupWizard';

export default function SetupPage() {
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const [user, setUser] = useState<User | null>(null);
  const [setup, setSetup] = useState<InstanceSetup | null>(null);
  const [loading, setLoading] = useState(true);

  // First-admin claim form (shown only when 0 usable admins exist on self-host)
  const [claimCode, setClaimCode] = useState('');
  const [claiming, setClaiming] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const loadState = useCallback(async () => {
    try {
      const me = await authApi.getCurrentUser();
      setUser(me);
      const s = await instanceSetupApi.get().catch(() => null);
      setSetup(s);
    } catch (err) {
      if (isDefinitiveAuthFailure(err)) {
        routerRef.current.push('/login?redirect=/setup');
        return;
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const isAdmin = Boolean(setup?.viewer.admin || user?.role === 'ADMIN');
  const needsFirstAdminClaim = Boolean(
    !isAdmin &&
      !user?.isChild &&
      setup?.instance.selfHosted &&
      setup?.bootstrap?.hasAdmin === false,
  );
  const logsCommand = setup?.bootstrap?.lite
    ? 'docker logs digby-lite | grep "Setup code"'
    : 'docker logs digby-backend | grep "Setup code"';

  const handleCopyLogsCommand = async () => {
    try {
      await copyTextToClipboard(logsCommand);
      setCopiedCmd(true);
      toast.success('Copied log command');
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      toast.error('Could not copy — select the command manually.');
    }
  };

  const handleClaimFirstAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = claimCode.trim();
    if (!trimmed) return;
    setClaimError(null);
    setClaiming(true);
    try {
      const res = await authApi.claimFirstAdmin(trimmed);
      setUser(res.user);
      const refreshedSetup = await instanceSetupApi.get().catch(() => null);
      setSetup(refreshedSetup);
      toast.success('Administrator access unlocked — welcome to Digby Setup!');
    } catch (err: any) {
      const msg =
        err?.response?.data?.error ||
        err?.response?.data?.message ||
        'Could not verify that setup code. Double-check your server logs and try again.';
      setClaimError(msg);
    } finally {
      setClaiming(false);
    }
  };

  return (
    // fixed inset-0 + flex-1 min-h-0 overflow-y-auto: globals.css disables body
    // scroll app-wide, so a min-h-screen root cannot scroll below the fold.
    <div
      data-testid="setup-page-shell"
      className="fixed inset-0 flex flex-col bg-bg text-ink overflow-hidden"
      style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}
    >
      {/* Fixed top chrome */}
      <header
        className="shrink-0 border-b border-line bg-raised/90 backdrop-blur-sm z-10"
        style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
      >
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between px-4 sm:px-6">
          <NextLink
            href="/digby"
            className="inline-flex items-center gap-2 text-sm font-semibold tracking-tight text-ink hover:opacity-85"
          >
            <span>Digby</span>
            <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[10px] font-medium text-ink-3">
              Setup
            </span>
          </NextLink>

          <Button variant="ghost" size="sm" asChild className="gap-1.5 text-xs text-ink-2">
            <NextLink href="/digby">
              <ArrowLeft className="size-3.5" aria-hidden />
              Back to Digby
            </NextLink>
          </Button>
        </div>
      </header>

      {/* Independent scroll container so every wizard step scrolls smoothly */}
      <main
        id="main"
        tabIndex={-1}
        data-testid="setup-page-scroller"
        className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain outline-none"
      >
        <div className="mx-auto max-w-4xl px-4 py-6 pb-[calc(3.5rem+env(safe-area-inset-bottom,0px))] sm:px-6 sm:py-10">
          {loading ? (
            <div className="mx-auto flex max-w-md items-center justify-center gap-2.5 rounded-2xl border border-line bg-raised p-8 text-sm text-ink-3">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              Loading your instance configuration…
            </div>
          ) : needsFirstAdminClaim ? (
            <div
              data-testid="setup-claim-admin-card"
              className="mx-auto max-w-xl rounded-2xl border border-line bg-raised p-6 sm:p-8 shadow-sm space-y-5"
            >
              <div className="flex items-start gap-3.5">
                <div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-line bg-surface text-ink">
                  <KeyRound className="size-5" aria-hidden />
                </div>
                <div className="space-y-1">
                  <h1 className="text-lg font-semibold tracking-tight text-ink">
                    Claim your first Administrator account
                  </h1>
                  <p className="text-sm leading-relaxed text-ink-2">
                    No administrator exists on this Digby instance yet. Enter the one-time{' '}
                    <span className="font-medium text-ink">Setup code</span> printed in your server startup logs to
                    unlock Admin access for <span className="font-mono text-xs text-ink">{user?.email}</span> and launch
                    the Setup Wizard right away.
                  </p>
                </div>
              </div>

              <div className="rounded-xl border border-line bg-surface/70 p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs font-medium text-ink-2">
                  <span className="inline-flex items-center gap-1.5">
                    <Terminal className="size-3.5" aria-hidden />
                    Find your one-time Setup code
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleCopyLogsCommand()}
                    className="h-7 gap-1 px-2 text-[11px]"
                  >
                    {copiedCmd ? <Check className="size-3 text-ok" /> : <Copy className="size-3" />}
                    {copiedCmd ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-line bg-bg px-3 py-2 font-mono text-xs text-ink">
                  {logsCommand}
                </pre>
              </div>

              <form onSubmit={handleClaimFirstAdmin} className="space-y-3">
                <div className="space-y-1.5">
                  <label htmlFor="setup-claim-code" className="text-xs font-medium text-ink">
                    One-time Setup code
                  </label>
                  <input
                    id="setup-claim-code"
                    data-testid="setup-claim-code-input"
                    type="text"
                    value={claimCode}
                    onChange={(e) => {
                      setClaimCode(e.target.value);
                      setClaimError(null);
                    }}
                    placeholder="DIGBY-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                    autoComplete="off"
                    spellCheck={false}
                    className="w-full rounded-xl border border-line bg-bg px-3.5 py-2.5 font-mono text-sm text-ink placeholder:text-ink-3 focus:border-ink focus:outline-none"
                  />
                </div>

                {claimError && (
                  <p role="alert" data-testid="setup-claim-error" className="text-xs text-destructive">
                    {claimError}
                  </p>
                )}

                <Button
                  type="submit"
                  disabled={claiming || !claimCode.trim()}
                  data-testid="setup-claim-submit"
                  className="w-full gap-2"
                >
                  {claiming ? (
                    <>
                      <Loader2 className="size-4 animate-spin" aria-hidden />
                      Verifying Setup code…
                    </>
                  ) : (
                    <>
                      Claim Administrator &amp; Launch Wizard
                      <ArrowRight className="size-4" aria-hidden />
                    </>
                  )}
                </Button>
              </form>

              <details className="rounded-xl border border-line bg-bg-2/50 px-3.5 py-2.5 text-xs text-ink-2">
                <summary className="cursor-pointer font-medium text-ink">
                  Prefer to assign admin via <code className="font-mono">.env</code> instead?
                </summary>
                <p className="mt-2 leading-relaxed">
                  Set <code className="font-mono text-ink">SELFHOST_ADMIN_EMAIL={user?.email || 'you@example.com'}</code>{' '}
                  in your <code className="font-mono">.env</code> file, run{' '}
                  <code className="font-mono text-ink">docker compose up -d</code>, and refresh this page — no log-out
                  required.
                </p>
              </details>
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
                  <NextLink href="/digby">Return to Digby</NextLink>
                </Button>
              </div>
            </div>
          ) : (
            <SetupWizard mode="page" initialSetup={setup} />
          )}
        </div>
      </main>
    </div>
  );
}
