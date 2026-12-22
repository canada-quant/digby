'use client';

/**
 * /forgot-password — request a password-reset link by email.
 *
 * Unauthenticated on purpose. Reads an optional `?email=` query parameter so
 * clicking "Forgot password?" from /login carries over whatever address the
 * user already typed. Always displays a uniform confirmation message on 200
 * (matching the backend's non-enumeration posture) and surfaces explicit
 * server errors (e.g., 429 rate limit or 503 unconfigured SMTP on self-host).
 */

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowLeft, Loader2, MailCheck } from 'lucide-react';
import { toast } from 'sonner';
import { authApi } from '@/lib/auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { BrandLogo } from '@/components/ui/custom/BrandLogo';
import { useBranding } from '@/app/branding/BrandingProvider';
import { useT } from '@/lib/i18n/client';
import { LanguageSwitch } from '@/components/i18n/LanguageSwitch';

function ForgotPasswordInner() {
  const searchParams = useSearchParams();
  const branding = useBranding();
  const t = useT('auth');

  const [email, setEmail] = useState(() => searchParams.get('email') ?? '');
  const [submittedEmail, setSubmittedEmail] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) return;
    setFormError(null);
    setIsLoading(true);
    try {
      await authApi.forgotPassword(trimmed);
      setSubmittedEmail(trimmed);
    } catch (error: any) {
      const msg =
        error?.response?.data?.error ||
        error?.response?.data?.message ||
        t('forgotPasswordFailed');
      setFormError(msg);
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    // h-dvh + internal scroll: globals.css disables body scroll app-wide, so a
    // min-h-dvh root has no scroll container and short viewports clip the form.
    <div className="h-dvh overflow-y-auto bg-background text-ink pwa-viewport-fill">
      <div className="flex min-h-full flex-col items-center justify-center px-5 py-12">
      <div className="w-full max-w-md">
        <div className="mb-8 flex items-center justify-between gap-3">
          <Link
            href="/login"
            className="inline-flex min-w-0 items-center gap-1.5 min-h-11 px-1 -ml-1 text-sm text-muted-foreground hover:text-foreground transition-colors touch-manipulation"
          >
            <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{t('backToSignIn')}</span>
          </Link>
          <LanguageSwitch />
        </div>

        <div className="mb-6 flex items-center gap-3">
          <div className="size-10 rounded-xl overflow-hidden shadow-sm shrink-0">
            <BrandLogo size={40} className="w-full h-full object-cover" />
          </div>
          <span className="text-lg font-bold tracking-tight">{branding.name}</span>
        </div>

        {submittedEmail ? (
          <div role="status" aria-live="polite" className="space-y-5">
            <div className="flex items-center gap-3">
              <MailCheck className="size-7 text-success shrink-0" aria-hidden />
              <h1 className="m-0 text-2xl font-bold tracking-tight">{t('resetEmailSentTitle')}</h1>
            </div>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {t('resetEmailSentBody', { email: submittedEmail })}
            </p>
            <div className="space-y-3 pt-2">
              <Button asChild className="h-11 w-full bg-send text-send-ink hover:opacity-90 border-0 font-semibold">
                <Link href="/login">{t('backToSignIn')}</Link>
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setSubmittedEmail(null);
                  setFormError(null);
                }}
                className="h-11 w-full"
              >
                {t('tryAnotherEmail')}
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <div className="mb-6">
              <h1 className="text-2xl font-bold tracking-tight">{t('forgotPasswordTitle')}</h1>
              <p className="mt-1 text-sm text-muted-foreground">{t('forgotPasswordSubtitle')}</p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="forgot-email">{t('email')}</Label>
                <Input
                  id="forgot-email"
                  type="email"
                  placeholder={t('emailPlaceholder')}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  disabled={isLoading}
                  autoComplete="email"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={!!formError}
                  className="h-11"
                />
              </div>

              {formError && (
                <p role="alert" className="text-sm text-destructive">
                  {formError}
                </p>
              )}

              <Button
                type="submit"
                disabled={isLoading || !email.trim()}
                className="h-11 w-full bg-send text-send-ink hover:opacity-90 border-0 font-semibold"
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 size-4 animate-spin" />
                    {t('sendingResetLink')}
                  </>
                ) : (
                  t('sendResetLink')
                )}
              </Button>
            </form>
          </div>
        )}
      </div>
      </div>
    </div>
  );
}

export default function ForgotPasswordPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center bg-background px-5 text-ink">
          <Loader2 className="size-8 animate-spin text-muted-foreground" />
        </div>
      }
    >
      <ForgotPasswordInner />
    </Suspense>
  );
}
