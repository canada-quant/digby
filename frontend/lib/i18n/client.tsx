'use client';

/**
 * SEC-8 i18n — the client side (docs/I18N.md).
 *
 *   const t = useT('auth');
 *   t('welcomeBack')                                  → "Welcome back"
 *   t('backToBrand', { brand: 'Digby' })              → "Back to Digby"
 *   t('chatCount', { count: 3 })                      → plural via Intl.PluralRules
 *   t.rich('acceptTerms', { terms: <Link …/> })        → ReactNode with elements in place
 *   const fmt = useFormat(); fmt.relative(iso)         → Intl, active locale
 *   const { locale, setLocale } = useLocale();
 *
 * <LocaleProvider> is mounted by the app's server layouts with the request's
 * locale and that locale's messages (lib/i18n/server.ts getRequestI18n). With
 * no provider above it (marketing pages, unit tests) every hook answers in the
 * en-CA source — which is why converted components render byte-identical
 * English in the existing test suites.
 */
import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useTransition,
  type ReactNode,
} from 'react';
import { useRouter, useServerInsertedHTML } from 'next/navigation';
import { DEFAULT_LOCALE, PSEUDO_LOCALE, intlLocale, isLocale, type AnyLocale, type Locale } from './config';
import { createTranslator, type LocaleMessages, type MessageKey, type TranslateParams, type Translator } from './translate';
import type { NamespaceName } from './catalogs/en-CA';
import { fetchSavedLocale, hasSession, saveLocalePreference, writeLocaleCookie } from './preference';
import { absoluteDate, relativeTime, relativeTimeLong, type AbsoluteDateStyle } from '../relative-time';
import { formatMessageTime } from '../format-message-time';

export interface SetLocaleOptions {
  /** Also save it as the signed-in user's preference (Account). The sign-in page only sets the cookie. */
  persist?: boolean;
}

interface I18nContextValue {
  locale: AnyLocale;
  messages: LocaleMessages | null;
  /** Switch language: cookie (+ saved preference), then a router refresh re-renders the server layouts. Resolves false when saving failed (nothing changed). */
  setLocale: (next: Locale, options?: SetLocaleOptions) => Promise<boolean>;
  /** A switch is in flight (the refresh has not landed yet). */
  switching: boolean;
}

const I18nContext = createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  messages: null,
  setLocale: async () => false,
  switching: false,
});

export interface LocaleProviderProps {
  locale: AnyLocale;
  messages: LocaleMessages | null;
  /** Apply the signed-in user's saved preference over the cookie (the app shell; not the sign-in page). */
  syncSavedPreference?: boolean;
  children?: ReactNode;
}

export function LocaleProvider({ locale, messages, syncSavedPreference = false, children }: LocaleProviderProps) {
  const router = useRouter();
  const [switching, startTransition] = useTransition();

  // <html lang>: the root layout is static (lang="en-CA"), so the server render
  // of a non-default locale inserts a one-line script into the document stream
  // that corrects the attribute before first paint; client switches set it in
  // the effect below, and leaving the provider restores the default.
  const langInserted = useRef(false);
  useServerInsertedHTML(() => {
    if (langInserted.current || locale === DEFAULT_LOCALE) return null;
    langInserted.current = true;
    return <script dangerouslySetInnerHTML={{ __html: `document.documentElement.lang=${JSON.stringify(locale)}` }} />;
  });
  useEffect(() => {
    document.documentElement.lang = locale;
    return () => {
      document.documentElement.lang = DEFAULT_LOCALE;
    };
  }, [locale]);

  const setLocale = useCallback(
    async (next: Locale, options: SetLocaleOptions = {}) => {
      if (options.persist && hasSession()) {
        try {
          await saveLocalePreference(next);
        } catch {
          return false;
        }
      }
      writeLocaleCookie(next);
      document.documentElement.lang = next;
      startTransition(() => router.refresh());
      return true;
    },
    [router],
  );

  const value = useMemo(() => ({ locale, messages, setLocale, switching }), [locale, messages, setLocale, switching]);

  return (
    <I18nContext.Provider value={value}>
      {syncSavedPreference && <SavedLocaleSync locale={locale} />}
      {children}
    </I18nContext.Provider>
  );
}

/**
 * The saved preference outranks the cookie (lib/i18n/negotiate.ts order), but
 * only the browser knows the user. Once per mount, when signed in:
 *  - a saved locale that differs from the rendered one → write the cookie and
 *    refresh (the server re-renders in the saved language);
 *  - no saved locale while the UI runs in a non-default locale (the browser
 *    negotiated French) → record it, so the chat agent answers in the language
 *    the user is reading (backend chat-agent/reply-language.ts).
 * Silent on any failure — the cookie keeps deciding.
 */
function SavedLocaleSync({ locale }: { locale: AnyLocale }) {
  const router = useRouter();
  const started = useRef(false);
  useEffect(() => {
    if (started.current || locale === PSEUDO_LOCALE || !hasSession()) return;
    started.current = true;
    fetchSavedLocale()
      .then((saved) => {
        if (saved && saved !== locale) {
          writeLocaleCookie(saved);
          router.refresh();
        } else if (!saved && isLocale(locale) && locale !== DEFAULT_LOCALE) {
          void saveLocalePreference(locale).catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }, [locale, router]);
  return null;
}

export function useLocale(): Pick<I18nContextValue, 'locale' | 'setLocale' | 'switching'> {
  const { locale, setLocale, switching } = useContext(I18nContext);
  return { locale, setLocale, switching };
}

export interface ClientTranslator<NS extends NamespaceName> extends Translator<NS> {
  /** Like t(), but placeholders named in `nodes` are filled with React nodes (links, <strong> …). */
  rich: (key: MessageKey<NS>, nodes: Record<string, ReactNode>, params?: TranslateParams) => ReactNode;
}

/** Split a translated string on `{name}` placeholders and put the matching nodes in place. */
export function renderRich(text: string, nodes: Record<string, ReactNode>): ReactNode {
  const parts = text.split(/(\{\w+\})/);
  return parts.map((part, i) => {
    const m = /^\{(\w+)\}$/.exec(part);
    if (m && m[1] in nodes) return <Fragment key={i}>{nodes[m[1]]}</Fragment>;
    return part ? <Fragment key={i}>{part}</Fragment> : null;
  });
}

/** The translator for one catalog namespace, in the active locale. */
export function useT<NS extends NamespaceName>(namespace: NS): ClientTranslator<NS> {
  const { locale, messages } = useContext(I18nContext);
  return useMemo(() => {
    const t = createTranslator(namespace, locale, messages) as ClientTranslator<NS>;
    // Rich placeholders are kept literal through t() (no string param for them), then swapped for nodes.
    t.rich = (key, nodes, params) => renderRich(t(key, params), nodes);
    return t;
  }, [namespace, locale, messages]);
}

/** Intl formatting in the active locale (English output is byte-identical to the pre-SEC-8 formatters). */
export function useFormat() {
  const { locale } = useContext(I18nContext);
  const tDates = useT('dates');
  return useMemo(() => {
    const intl = intlLocale(locale);
    const labels = { justNow: tDates('justNow'), inUnderAMinute: tDates('inUnderAMinute') };
    return {
      locale,
      /** The tag for raw Intl / toLocale*String calls (undefined = the runtime default, i.e. English as before). */
      intl,
      number: (n: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat(intl, options).format(n),
      /** Compact "3m ago" / "il y a 3 min". */
      relative: (iso: string | null | undefined, nowMs?: number) => relativeTime(iso, nowMs, locale, labels),
      /** Long "3 minutes ago" / "il y a 3 minutes". */
      relativeLong: (iso: string | Date | null | undefined) => relativeTimeLong(iso, locale),
      date: (iso: string | null | undefined, style?: AbsoluteDateStyle) => absoluteDate(iso, style, locale),
      /** Clock-of-day message stamp ("1:05 PM" / "13 h 05"), date-prefixed on older days. */
      messageTime: (ts?: string) => formatMessageTime(ts, locale),
      dateTime: (d: string | number | Date, options?: Intl.DateTimeFormatOptions) => new Date(d).toLocaleString(intl, options),
    };
  }, [locale, tDates]);
}
