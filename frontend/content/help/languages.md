# Languages (English and French)

Digby speaks Canadian English (`en-CA`) and Canadian French (`fr-CA`). This
page covers how to choose a language, how the choice is stored, and how to add a
string or a whole new language. It also lists the screens that are still
English only.

## Choosing your language

- **Signed in:** open **Account → Appearance → Language**
  (`/account?tab=language`) and pick **English** or **Français**. The choice is
  saved to your account, so it follows you to every device and browser.
- **Not signed in yet:** the sign-in page has a **Français** / **English**
  switch in its top-right corner. It remembers the choice in this browser.
- **Never chosen:** Digby follows your browser's language. French (any
  variety: `fr`, `fr-CA`, `fr-FR`, `fr-BE` …) gives you Canadian French;
  everything else gives you English.

Switching takes effect at once and keeps your place on the page.

When your interface is in French, **Digby also answers in French**, unless you
write to it in another language. A chat you start in English still gets English
answers.

Dates, times and numbers follow the language too: in French you get
« 7 sept. 2026 », « 13 h 05 », « il y a 3 min » and « 1 234,5 ». In English
they look exactly as they did before French was added.

## How the language is picked

Digby uses the first of these that applies:

1. the language saved to your account (`user_preferences.locale`);
2. the `digby_locale` browser cookie (set by either picker);
3. your browser's `Accept-Language`, in order of preference: the first French
   language becomes `fr-CA`, the first English one `en-CA`;
4. otherwise `en-CA`.

The server can only see 2 and 3, because Digby sessions are bearer tokens held
by the browser. So the page is rendered from the cookie or browser language,
and once the app knows who you are it checks your saved language. If the saved
language is different, it updates the cookie and refreshes the page data. If
you have never saved one and the app is showing French, it saves French for
you. That way the chat agent knows to answer in French.

| Where | What |
| --- | --- |
| `user_preferences.locale` | `''` = never chosen, `en-CA` or `fr-CA`. Migration `20261121100000_user_preferences_locale`. |
| `GET/PUT /api/crossmodel/preferences` | `locale` is read and written with the other preferences. Anything other than `en-CA` or `fr-CA` is refused with a 400. |
| `digby_locale` cookie | One year, `SameSite=Lax`. Read by the server render. |
| `<html lang>` | Follows the active language. |
| Chat system prompt | For `fr-CA`, one line: reply in French unless the user writes in another language (`backend/src/modules/crossmodel/chat-agent/reply-language.ts`). |

## How it is built (for developers)

There is no i18n library. The layer is small and lives in `frontend/lib/i18n/`:

| File | What it does |
| --- | --- |
| `config.ts` | The locale list (`LOCALES`), `DEFAULT_LOCALE`, the cookie name, the language names, and `intlLocale()` (the tag passed to `Intl`). |
| `negotiate.ts` | `negotiateLocale({ saved, cookie, acceptLanguage })`, a pure function. |
| `catalogs/en-CA/*.ts` | The source catalog, one module per surface (namespace): `common`, `dates`, `auth`, `account`, `composer`, `chat`, `nav`, `home`, `agents`, `teamAgents`. |
| `catalogs/fr-CA/*.ts` | The French catalog, typed against the source. A missing or extra key is a type error. |
| `translate.ts` | The translator core: interpolation and plurals. |
| `client.tsx` | `<LocaleProvider>` plus the `useT`, `useFormat` and `useLocale` hooks (`'use client'`). |
| `server.ts` | `getT`, `getRequestLocale` and `getRequestI18n` for server components. They read the request (`next/headers`). |
| `messages.ts` | Picks which messages a layout sends to the browser. Server-side only. |
| `pseudo.ts` | The `en-XA` pseudo-locale, for development and tests. |

### Using it

```tsx
// A client component
const t = useT('auth');
t('welcomeBack');                                  // "Welcome back" / "Content de vous revoir"
t('backToBrand', { brand: branding.name });        // interpolation: "Back to {brand}"
t('decisionsNeedYou', { count: n });               // plural, chosen with Intl.PluralRules
t.rich('acceptTerms', { terms: <Link …>{t('termsOfService')}</Link> }); // React nodes in place

const fmt = useFormat();
fmt.relative(iso);        // "3m ago" / "il y a 3 min"
fmt.relativeLong(iso);    // "3 minutes ago" / "il y a 3 minutes"
fmt.date(iso, 'medium');  // "Sep 7, 2026" / "7 sept. 2026"
fmt.messageTime(iso);     // "1:05 PM" / "13 h 05"
fmt.number(1234.5);       // "1,234.5" / "1 234,5"

const { locale, setLocale } = useLocale();
await setLocale('fr-CA', { persist: true });  // saves the preference, sets the cookie, refreshes

// A server component or generateMetadata
const t = await getT('nav');
```

The app's own layouts mount the provider: `app/crossmodel/layout.tsx` (the
whole app, and it syncs the saved preference), `app/login/layout.tsx` and
`app/verify-email/layout.tsx`. They call
`getRequestI18n([...namespaces])`, which always adds `common` and `dates`.

- **Outside a provider**, the hooks answer in `en-CA`. Marketing pages and the
  existing unit tests see exactly the English they always did.
- **The root layout stays static** (`lang="en-CA"`), so the marketing site keeps
  its prerender. The provider fixes `<html lang>` with a one-line script during
  the server render, and with an effect after a switch.
- **Bundles:** English is bundled with the client translator, because it is the
  fallback for every key. Another language reaches the browser only in that
  language's page data, and only the namespaces the layout asks for. French
  strings never sit in a client bundle.

### Message format

- A message is either a string with `{placeholders}`, or a plural object keyed by
  `Intl.PluralRules` categories. `other` is required. You can also give exact
  matches such as `=0`:

  ```ts
  eventCount: { one: '{count} event', other: '{count} events' },
  ```

  French counts 0 and 1 as `one`, and uses `many` for very large round numbers.
  A missing category falls back to `other`.
- A placeholder with no value is left visible as `{name}`, so the bug shows
  instead of the value silently vanishing.
- Numbers are inserted as plain digits, so the English output matches the old
  literals exactly. To get grouping, format the number first with
  `fmt.number()`.
- Never build a sentence out of pieces. Give the whole sentence one key and
  use `t.rich` for links or bold inside it.

## Adding a string

1. Add the key to the right namespace in `catalogs/en-CA/<namespace>.ts`.
   Name it for its meaning (`deleteChatTitle`), not its wording.
2. Add the French translation to `catalogs/fr-CA/<namespace>.ts`. TypeScript
   refuses the build until you do.
3. Use it: `const t = useT('<namespace>'); t('yourKey', { … })`.
4. Run `npx vitest run lib/i18n`. The parity test checks the key sets and
   placeholders, and the typography test checks the French punctuation.

A new surface can have its own namespace: add the module to both catalog
`index.ts` files, then to the layout's `getRequestI18n([...])` list if the
layout passes an explicit list.

## Adding a language

1. `frontend/lib/i18n/config.ts`: add it to `LOCALES` and `LOCALE_NAMES`
   (the language's own name for itself). Update `intlLocale()` and the plural
   rules in `translate.ts` if they need it.
2. `frontend/lib/i18n/negotiate.ts`: map its browser tags in `matchLocaleTag`.
3. Create `catalogs/<locale>/`, one file per namespace, typed with
   `NamespaceTranslation<typeof en>` and collected in an `index.ts` typed
   `CatalogTranslation`. Register it in `messages.ts` `catalogFor`.
4. Backend: add it to `SUPPORTED_UI_LOCALES` in
   `backend/src/modules/crossmodel/ui-locale.ts`. If the agent should answer in
   it, extend `replyLanguageLine` in `chat-agent/reply-language.ts`.
5. Extend `catalog-parity.test.ts` with the new locale and any typography rules
   it has.

## Conventions

- **English does not change.** A converted string keeps today's exact English
  wording. Fix a typo only on purpose, and say so in the change.
- **Product names stay as they are:** Digby, Digby Code, Digby Kids. Language
  names are always written in their own language and carry a `lang` attribute.
- **Canadian French, OQLF-friendly.** Use « courriel », « téléverser »,
  « discussion » for chat, « séance » for session, « NIP » for PIN,
  « clavardage » only where it reads naturally. Adapt rather than translate word
  for word. The guest-home taglines adapt the English wordplay.
- **Vous for the interface.** Example prompts the user sends to Digby (home
  starters, news follow-ups) use *tu*, the way people write to an assistant.
- **French typography:** a non-breaking space (` `) before `:` `;` `?`
  `!` and `%`, between a number and its unit, and inside « ». Use
  typographic apostrophes (’) and no straight double quotes. Write the
  non-breaking space as the visible escape ` ` in the catalogs.
- **Plan for longer text.** French runs about 30% longer, so labels need
  `truncate`, wrapping or a menu that can grow (the chat-row menus use
  `min-w-40`, not a fixed width). Check the layout in the pseudo-locale.
- **Dates, times and numbers always go through `Intl`** (`useFormat`). Never
  hand-roll month names. English keeps passing `undefined` to `Intl`, exactly as
  before.
- **Server boundaries:** never add `'use client'` to a server component just to
  translate it. Use `getT` instead.

## Guards

| Guard | File |
| --- | --- |
| `fr-CA` has exactly the `en-CA` keys, the same placeholders per key, plurals stay plurals, and no empty strings | `lib/i18n/catalog-parity.test.ts` |
| French typography (non-breaking spaces, « », apostrophes) | `lib/i18n/catalog-parity.test.ts` |
| Pseudo-locale: every visible string in converted components comes from a catalog | `lib/i18n/i18n-render.test.tsx` |
| No hard-coded JSX copy in fully converted files | `lib/i18n/no-hardcoded-jsx-text.test.ts` |
| Negotiation order and tag mapping | `lib/i18n/negotiate.test.ts` |
| Interpolation, plurals, `useT` and `Intl` formatting | `lib/i18n/translate.test.tsx` |
| The pickers save the preference; the provider syncs it and sets `<html lang>` | `app/crossmodel/account/LanguageSection.test.tsx` |
| The API accepts only supported locales | `backend/src/modules/crossmodel/crossmodel.controller.preferences-locale.sec8.test.ts` |
| The system-prompt language line | `backend/src/modules/crossmodel/chat-agent/reply-language.sec8.test.ts` |

**The pseudo-locale (`en-XA`)** turns every catalog string into accented,
lengthened, bracketed text: "New chat" becomes « ⟦Ñéŵ çĥåţ ···⟧ ». English that
skipped the catalog stands out, and layouts get tested against longer text. To
use it in development, set the `digby_locale` cookie to `en-XA` and reload. It
is never offered in the pickers, the backend never stores it, and production
builds ignore it.

Source-level pin tests (the `readFileSync` + `toContain` idiom) read a
converted file *plus* its English copy, through `withCatalogCopy()` in
`lib/i18n/test-helpers.ts`. The pinned English sentence stays pinned word for
word.

## Translated screens

- The app shell: sidebar, chat list (recency groups, row menus, archived, export,
  deep search), chat header, guest sidebar, account menu, and the folder,
  move, share, delete and parent-PIN dialogs with their toasts.
- Home: greeting and date, weather line, guest intro and starters, rotating
  taglines, daily briefing, the Today calendar card (including the Mac Calendar
  notices), and the guest footer.
- The chat composer (home and in-chat), message actions (copy, read aloud,
  feedback, regenerate, branch, edit and resend) and the report-an-issue form.
- Sign in, sign up, directory (LDAP) sign-in and email verification.
- Account: the page chrome and every tab name, Profile, Appearance, Language,
  Change password (security) and Browser notifications.
- Agents: the Proactive tab (its label, settings, findings and their actions),
  and the managed-schedule note in an agent's Schedules tab.
- Phone (SUP-7): Account → Phone (verify your number, your own Digby number),
  an agent's Phone tab (settings, calls and texts) and the Phone section of
  Admin (`telephony` catalog).
- Notes: the Notes page (list, editor, history, attach to a chat), the
  composer's "attach a note" picker, the attached-notes chips and the card for
  one of Digby's note edits.
- Integrations: the connector catalogue (search, categories, statuses,
  "Request a connector", the computer-control setting, the admin's "Most
  requested" list), the automation-bridge dialog, and the MCP servers section
  (server cards with their health and test lines, the add and edit dialog with
  its local-server fields, the quick-start templates) (namespace
  `connectors`). The rest of the Integrations tab is still English.
- Skills: the whole Account → Skills tab (My skills with its add, edit and
  import forms, Suggested, Registry, scan results) and the admin skill
  registry (namespace `skills`).
- Shared building blocks: dialog close, password show and hide, the load-error
  state, the back button, and the shared-chat page title.
- Relative and absolute dates, message times and numbers on those screens.

Digby has no password-reset or MFA screens, so there was nothing there to
translate. The admin "reset a user's password" dialog is part of Admin, in the
list below.

## Still English only

These screens still work under `fr-CA` but show English. Each one moves to the
catalogs when it is converted. Add a converted file to
`no-hardcoded-jsx-text.test.ts`.

- **Public site:** marketing pages under `app/(site)`, the legal pages, the
  help centre (`/help`) and its documents, the 404 and error pages, the root
  layout's "Skip to content" link, the PWA install prompt and the update
  notification.
- **Account tabs** other than Profile, Appearance and Skills: Memory, Prompts,
  Approvals, Saved logins, Coding, Developer, Feedback, Integrations (apart
  from the parts listed above), Kids and Admin (apart from the skill registry).
- **Other app areas:** Management, Assistants, Agents (all but the Proactive and Phone tabs), Files, project and folder
  settings, Instances, the AI Profile interview (`/profile`), and the body of
  shared chat and project pages.
- **Inside a chat:** Digby Code session chrome, the side panel (Settings,
  files, canvas, schedules), tool-activity and machine or supervisor cards,
  owner-question and approval cards and their toasts, the model picker, the
  depth and transparency pills, the verification footer, attachment chips and
  notices, the slash-command menu, and the import-chats, autonomy, iMessage and
  browser-takeover dialogs.
- **Small library strings:** the ghost-mode tooltips (`lib/ghost-mode.ts`),
  the news freshness chips (`lib/news-freshness.ts`), the device names on the
  notifications list ("Firefox on Linux"), and the compact "3m ago" stamps in
  unconverted components.
- **Text the server sends:** API error messages (for example a refused sign-in),
  email-verification refusals, outgoing emails and push notifications, agent
  progress lines, news headlines and summaries, and weather descriptions.
- **Operator branding:** the instance name, tagline, title and description come
  from `DIGBY_BRAND_*`. They are English by default.
- **Native apps:** the macOS app, the Windows shell and the iMessage agent.
