'use client';

import { Languages, Loader2 } from 'lucide-react';
import { LOCALE_NAMES, type Locale } from '@/lib/i18n/config';
import { useLocale } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';

/**
 * SEC-8 — the compact language switch for pages without a signed-in user (the
 * sign-in page): one link-style button naming the OTHER language in that
 * language ("Français" / "English", the Canada.ca convention), marked with its
 * own `lang` so a screen reader pronounces it correctly. It only sets the
 * cookie; the app shell applies the saved preference once the user signs in.
 * Account → Appearance → Language is the signed-in picker (LanguageSection).
 */
export function LanguageSwitch({ className }: { className?: string }) {
  const { locale, setLocale, switching } = useLocale();
  const target: Locale = locale === 'fr-CA' ? 'en-CA' : 'fr-CA';
  return (
    <button
      type="button"
      lang={target}
      data-testid="language-switch"
      onClick={() => void setLocale(target)}
      disabled={switching}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 min-h-11 px-2 -mr-2 rounded-md text-sm text-muted-foreground hover:text-foreground transition-colors touch-manipulation disabled:opacity-60',
        className,
      )}
    >
      {switching ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Languages className="size-3.5" aria-hidden />}
      {LOCALE_NAMES[target]}
    </button>
  );
}
