'use client';

/**
 * /reset-password — the page the emailed password-reset link lands on.
 *
 * Reads `?token=` from the query string inside a Suspense boundary (App Router
 * requirement) and lets the user choose a new password (min 8 chars, matching
 * register & change-password). Surfaces the server's exact refusal text
 * (invalid / expired / already used) alongside a direct link to request a
 * fresh reset email.
 */

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowLeft, CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { authApi } from '@/lib/auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PasswordToggle } from '@/components/ui/password-toggle';
import { BrandLogo } from '@/components/ui/custom/BrandLogo';
import { useBranding } from '@/app/branding/BrandingProvider';
import { useT } from '@/lib/i18n/client';
import { LanguageSwitch } from '@/components/i18n/LanguageSwitch';
import { cn } from '@/lib/utils';

function ResetPasswordInner() {
  const searchParams = useSearchParams();
  const token = (searchParams.get('token') ?? '').trim();
  const branding = useBranding();
  const t = useT('auth');

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;

    const trimmed = newPassword.trim();
    if (trimmed.length < 8) {
      const msg = t('passwordTooShort', { min: 8 });
      setFormError(msg);
      toast.error(msg);
      return;
    }
    if (confirmPassword && trimmed !== confirmPassword.trim()) {
      const msg = t('passwordsDontMatch');
      setFormError(msg);
      toast.error(msg);
      return;
    }

    setFormError(null);
    setIsLoading(true);
    try {
      await authApi.resetPassword(token, trimmed);
      setDone(true);
      toast.success(t('passwordResetToast'));
    } catch (error: any) {
      const msg =
        error?.response?.data?.error ||
        error?.response?.data?.message ||
        t('resetFailed');
      setFormError(msg);
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  };

  const mismatch = !!confirmPassword && newPassword.trim() !== confirmPassword.trim();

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

        {!token ? (
          <div role="alert" className="space-y-5 text-center">
            <XCircle className="mx-auto size-10 text-destructive" aria-hidden />
            <div>
              <h1 className="m-0 mb-2 text-2xl font-semibold">{t('linkFailed')}</h1>
              <p className="text-sm text-muted-foreground">{t('resetMissingToken')}</p>
            </div>
            <div className="space-y-3 pt-1">
              <Button asChild className="h-11 w-full bg-send text-send-ink hover:opacity-90 border-0 font-semibold">
                <Link href="/forgot-password">{t('requestNewResetLink')}</Link>
              </Button>
              <p className="text-xs text-muted-foreground">
                <Link href="/login" className="underline underline-offset-2 hover:text-ink">
                  {t('backToSignIn')}
                </Link>
              </p>
            </div>
          </div>
        ) : done ? (
          <div role="status" aria-live="polite" className="space-y-5 text-center">
            <CheckCircle2 className="mx-auto size-10 text-success" aria-hidden />
            <div>
              <h1 className="m-0 mb-2 text-2xl font-semibold">{t('passwordResetDoneTitle')}</h1>
              <p className="text-sm text-muted-foreground">{t('passwordResetDoneBody')}</p>
            </div>
            <Button asChild className="h-11 w-full bg-send text-send-ink hover:opacity-90 border-0 font-semibold">
              <Link href="/login">{t('signIn')}</Link>
            </Button>
          </div>
        ) : (
          <div>
            <div className="mb-6">
              <h1 className="text-2xl font-bold tracking-tight">{t('resetPasswordTitle')}</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {t('resetPasswordSubtitle', { brand: branding.name })}
              </p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="reset-password">{t('newPassword')}</Label>
                <div className="relative">
                  <Input
                    id="reset-password"
                    type={showPassword ? 'text' : 'password'}
                    placeholder={t('passwordMinPlaceholder', { min: 8 })}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    required
                    minLength={8}
                    disabled={isLoading}
                    autoComplete="new-password"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-invalid={!!formError}
                    className="h-11 pr-12"
                  />
                  <PasswordToggle
                    visible={showPassword}
                    onToggle={() => setShowPassword((v) => !v)}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="reset-password-confirm">{t('confirmNewPassword')}</Label>
                <div className="relative">
                  <Input
                    id="reset-password-confirm"
                    type={showConfirm ? 'text' : 'password'}
                    placeholder={t('confirmPasswordPlaceholder')}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    required
                    disabled={isLoading}
                    autoComplete="new-password"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    className={cn(
                      'h-11 pr-12',
                      mismatch ? 'border-destructive focus-visible:ring-destructive' : '',
                    )}
                  />
                  <PasswordToggle
                    visible={showConfirm}
                    onToggle={() => setShowConfirm((v) => !v)}
                    showLabel={t('showConfirmPassword')}
                    hideLabel={t('hideConfirmPassword')}
                  />
                </div>
                {mismatch && (
                  <p role="alert" className="text-xs text-destructive">
                    {t('passwordsDontMatch')}
                  </p>
                )}
              </div>

              {formError && (
                <div role="alert" className="space-y-2">
                  <p className="text-sm text-destructive">{formError}</p>
                  <p className="text-xs text-muted-foreground">
                    <Link href="/forgot-password" className="underline underline-offset-2 hover:text-ink">
                      {t('requestNewResetLink')}
                    </Link>
                  </p>
                </div>
              )}

              <Button
                type="submit"
                disabled={
                  isLoading ||
                  newPassword.trim().length < 8 ||
                  !confirmPassword ||
                  mismatch
                }
                className="h-11 w-full bg-send text-send-ink hover:opacity-90 border-0 font-semibold"
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 size-4 animate-spin" />
                    {t('resettingPassword')}
                  </>
                ) : (
                  t('resetPasswordSubmit')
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

export default function ResetPasswordPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center bg-background px-5 text-ink">
          <Loader2 className="size-8 animate-spin text-muted-foreground" />
        </div>
      }
    >
      <ResetPasswordInner />
    </Suspense>
  );
}
