'use client';

/**
 * Step card (ticket 9f94d009) — the global "Resume steps" pill.
 *
 * When the user has left the chat workspace to follow Digby's numbered steps
 * (e.g. `/account`, `/projects`, `/help`), a small fixed pill at bottom-center
 * leads back to that chat and can be dismissed with ×.
 *
 * POSITION & VISIBILITY (ticket c87e9d37):
 * - Hidden on the chat workspace itself (`/` — rewritten by proxy.ts to
 *   `/digby` — plus `/digby*`, `/crossmodel*`, `/shared/*`, and auth routes):
 *   `app/digby/page.tsx` keeps chat navigation on `/` and strips `?chatId=` via
 *   `history.replaceState`, so showing the pill on `/` overlaid the sidebar
 *   account footer (bottom-left) or chat composer (bottom-center).
 * - Anchored bottom-center (`left-1/2 -translate-x-1/2`) at `z-(--z-rail)` so
 *   on non-chat pages it clears both left-rail footers (bottom-left) and the
 *   Sonner toaster (bottom-right, `providers.tsx`), and stays beneath drawers
 *   (`z-(--z-overlay)`) and modals (`z-(--z-modal)`).
 *
 * MOUNT LOCALE (investigated, ticket part F): this sits in app/layout.tsx
 * NEXT TO <Providers>, not inside a <LocaleProvider>. The locale provider is
 * mounted per ROUTE (each route's app/.../layout.tsx via getRequestI18n), never at the root,
 * so nothing in the root layout is under it and `useT` here would silently
 * answer in en-CA for a French user. Instead the pill reads the locale cookie
 * (the same one the server render negotiates with) and builds its translator
 * with createTranslator('stepCard', locale, stepCardMessages(locale)) from
 * lib/i18n/step-card-strings.ts — the client-safe module holding ONLY this
 * namespace. lib/i18n/messages.ts (server-only, whole catalogs) is never
 * imported here (pinned by StepCardResumePill.test.ts).
 *
 * MOUNT OWNER (reviewer finding 1): the root layout has NO auth context
 * (app/providers.tsx is QueryClient + Theme only; the only `/auth/me` read is
 * app/digby/page.tsx, which drives `syncDraftOwnerFromAuth`). No existing hook
 * can be reused without a new request, so the pill makes no auth fetch. It
 * reads the card under the owner currently in force — anonymous on a direct
 * load of a non-chat route — and re-reads the moment the owner changes
 * (`onDraftOwnerChange`), clearing the outgoing account's card first. So a
 * card written while anonymous is found under the anonymous bucket, and the
 * signed-in account's card appears as soon as the chat page resolves the
 * identity; until then on a direct /account load the pill shows nothing (it
 * defers rather than reading another account's bucket).
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ListChecks, X } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { chatHref } from '@/lib/named-agents';
import { createTranslator } from '@/lib/i18n/translate';
import { stepCardMessages } from '@/lib/i18n/step-card-strings';
import { LOCALE_COOKIE, isLocale, type Locale } from '@/lib/i18n/config';
import { onDraftOwnerChange } from '@/lib/draft-store';
import { stepCardDisplayTitle } from '@/lib/step-card';
import { dismissStepCard, latestStepCardChat, subscribeStepCards } from '@/lib/step-card-store';

/** Routes where the global pill must stay hidden (chat workspace + auth screens). */
const HIDDEN_EXACT_PATHS = new Set([
  '/',
  '/digby',
  '/crossmodel',
  '/login',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
]);

const HIDDEN_PREFIXES = ['/digby/', '/crossmodel/', '/shared/'] as const;

export function isStepCardPillHiddenPath(pathname: string | null | undefined): boolean {
  if (!pathname) return true;
  if (HIDDEN_EXACT_PATHS.has(pathname)) return true;
  return HIDDEN_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function cookieLocale(): Locale | null {
  if (typeof document === 'undefined') return null;
  const hit = document.cookie.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${LOCALE_COOKIE}=`));
  const value = hit ? decodeURIComponent(hit.slice(LOCALE_COOKIE.length + 1)) : '';
  return isLocale(value) ? value : null;
}

export function StepCardResumePill() {
  const pathname = usePathname();
  const [latest, setLatest] = useState<ReturnType<typeof latestStepCardChat>>(null);
  const [locale, setLocale] = useState<Locale | null>(null);
  const [ownerVersion, setOwnerVersion] = useState(0);

  useEffect(() => {
    setLocale(cookieLocale());
    setLatest(latestStepCardChat());
    const unsubscribeCards = subscribeStepCards(() => { setLatest(latestStepCardChat()); });
    // Clear the outgoing account's card at the transition; the effect on
    // ownerVersion then reads under the owner now in force.
    const unsubscribeOwner = onDraftOwnerChange(() => { setLatest(null); setOwnerVersion((v) => v + 1); });
    return () => { unsubscribeCards(); unsubscribeOwner(); };
  }, []);

  useEffect(() => {
    if (ownerVersion === 0) return;
    setLatest(latestStepCardChat());
  }, [ownerVersion]);

  // Not yet read (SSR and the first frame): render nothing rather than flash.
  if (!latest) return null;
  if (isStepCardPillHiddenPath(pathname)) return null;

  const t = createTranslator('stepCard', locale ?? 'en-CA', locale ? stepCardMessages(locale) : null);
  // Display-time scrub: cards written before the title cleanup, or with a stray
  // heading marker, must not surface raw "## " markdown in the pill.
  const label = `${t('resume')} — ${stepCardDisplayTitle(latest.card.title)}`;

  return (
    <div
      className="dg-font-text fixed bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] left-1/2 z-(--z-rail) flex max-w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-1 rounded-full border border-line bg-raised py-1 pl-2.5 pr-1.5 text-[12px] text-ink-2 shadow-sm"
      data-step-card-resume={latest.chatId}
    >
      <Link
        href={chatHref(latest.chatId)}
        className="flex min-w-0 items-center gap-2 rounded-full py-0.5 pr-1 transition-colors hover:text-ink"
        title={label}
      >
        <ListChecks className="size-3.5 flex-shrink-0 text-ink-3" aria-hidden />
        <span className="truncate">{label}</span>
      </Link>
      <button
        type="button"
        onClick={() => dismissStepCard(latest.chatId)}
        className="flex size-5 flex-shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-hover hover:text-ink"
        title={t('dismissTitle')}
        aria-label={t('dismissTitle')}
        data-step-card-resume-dismiss
      >
        <X className="size-3" aria-hidden />
      </button>
    </div>
  );
}
