'use client';

/**
 * Account → Appearance → Language (SEC-8, docs/I18N.md).
 *
 * Saves the choice to the user's preferences (PUT /api/crossmodel/preferences
 * { locale }) — it follows them to every device and sets the chat agent's
 * reply language — then mirrors it into the digby_locale cookie and refreshes
 * the server layouts, so the switch needs no full reload. A failed save
 * changes nothing and says so. Locale names are endonyms (never translated)
 * and carry their own `lang` for screen readers.
 */
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { LOCALES, LOCALE_NAMES, type Locale } from '@/lib/i18n/config';
import { useLocale, useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';

export function LanguageSection() {
  const t = useT('account');
  const { locale, setLocale, switching } = useLocale();

  const choose = async (next: Locale) => {
    if (next === locale || switching) return;
    const ok = await setLocale(next, { persist: true });
    if (ok) toast.success(t('languageSaved'));
    else toast.error(t('languageSaveFailed'));
  };

  return (
    <div data-testid="language-section">
      <h2 className="text-sm font-semibold mb-1 flex items-center gap-2">
        {t('languageTitle')}
        {switching && <Loader2 className="size-3.5 animate-spin text-ink-3" aria-hidden />}
      </h2>
      <p className="text-xs text-muted-foreground mb-4">{t('languageHint')}</p>
      <div role="radiogroup" aria-label={t('languageTitle')} className="flex flex-col gap-2 sm:flex-row">
        {LOCALES.map((value) => (
          <label
            key={value}
            lang={value}
            className={cn(
              'flex flex-1 items-center gap-3 rounded-lg border px-4 py-3 cursor-pointer transition-colors',
              locale === value ? 'border-brand-accent bg-brand-soft' : 'border-border hover:bg-muted/50',
              switching && 'cursor-wait opacity-80',
            )}
          >
            <input
              type="radio"
              name="locale"
              value={value}
              checked={locale === value}
              disabled={switching}
              onChange={() => void choose(value)}
              className="accent-brand-accent"
            />
            <span className="text-sm font-medium">{LOCALE_NAMES[value]}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
