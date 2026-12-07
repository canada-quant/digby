'use client';

import { WifiOff, RefreshCw, ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useBranding } from '@/app/branding/BrandingProvider';
import { useLocale, useT } from '@/lib/i18n/client';
import { DEFAULT_LOCALE } from '@/lib/i18n/config';
import { cn } from '@/lib/utils';

export interface AuthLoadErrorProps {
  /** Override the primary heading (defaults to "Could not reach <brand> right now"). */
  title?: string;
  /** Override the supporting copy (defaults to common.loadError). */
  message?: string;
  /** Re-run the auth/page load. */
  onRetry: () => void;
  /** Disable the retry button and spin its icon while a retry is in flight. */
  retrying?: boolean;
  /** Optional secondary navigation action (e.g. "Back to chats"). */
  onBack?: () => void;
  backLabel?: string;
  className?: string;
}

/**
 * Full-viewport calm error state shown when a route's initial auth/data load
 * fails with a transient non-auth error (network blip, timeout, 5xx) instead
 * of trapping the user on an infinite spinner.
 */
export function AuthLoadError({
  title,
  message,
  onRetry,
  retrying = false,
  onBack,
  backLabel = 'Back to chats',
  className,
}: AuthLoadErrorProps) {
  const branding = useBranding();
  const { locale } = useLocale();
  const tCommon = useT('common');

  const heading = title ?? `Could not reach ${branding.name} right now`;
  const body = message ?? tCommon('loadError');
  const retryText = retrying
    ? tCommon('retrying')
    : locale === DEFAULT_LOCALE
      ? 'Try again'
      : tCommon('retry');

  return (
    <div
      role="alert"
      className={cn(
        'fixed inset-0 flex items-center justify-center bg-background px-6 text-center',
        className,
      )}
    >
      <div className="w-full max-w-sm rounded-2xl border border-line bg-surface/60 px-6 py-8 shadow-(--shadow) space-y-4">
        <div className="mx-auto size-11 rounded-full bg-hover text-ink-2 flex items-center justify-center">
          <WifiOff className="size-5" aria-hidden="true" />
        </div>
        <div className="space-y-1.5">
          <h2 className="text-base font-semibold text-ink">{heading}</h2>
          <p className="text-xs text-ink-2 leading-relaxed text-balance">{body}</p>
        </div>
        <div className="flex items-center justify-center gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onRetry}
            disabled={retrying}
            className="min-h-10 gap-2"
          >
            <RefreshCw className={cn('size-3.5', retrying && 'animate-spin')} aria-hidden="true" />
            {retryText}
          </Button>
          {onBack && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onBack}
              className="min-h-10 gap-1.5 text-ink-2"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              {backLabel}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
