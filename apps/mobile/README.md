# Digby mobile (M0, M1, M1.5 shipped in code; M2 "ship it" = SUP-8)

Expo app for iOS + Android — Workstream B of the client-platforms roadmap
(§3; roadmap §3.4 carries the milestone ladder with ship ticks). The
user-facing guide is [docs/MOBILE.md](../../docs/MOBILE.md) (also at /help/mobile).

- **Stack:** Expo SDK 57 (expo `~57.0.25`, React Native 0.86.3, React 19.2) +
  expo-router + TypeScript — the roadmap §3.1 decision.
- **API:** the shared typed client in [`packages/api`](../../packages/api)
  (`@digby/api`): auth, chats + SSE, push (+ SUP-8 notification settings),
  agents (list, detail, activity, findings, hand-off, pause / resume, widget
  summary) and the inbox (approvals, "needs you").
- **Auth:** email/password against `/api/auth/*`. The 15-min access token lives
  in memory only; the refresh token persists in `expo-secure-store`
  (Keychain/Keystore), is sent in the **body** of `/auth/refresh`, and every
  rotated token is stored (the backend deletes the presented one). One shared
  client per process (`lib/session.ts`) so the UI and background work never
  race a rotation. `Authorization: Bearer` rides both SSE legs.

## Milestones

| Milestone | State | What |
|---|---|---|
| M0 | shipped | Sign-in, chat list, chat detail with live SSE streaming, image attachments |
| M1 | shipped | Expo Push registration, run-finished push, backgrounding / re-attach |
| M1.5 (+ M2-prep) | code shipped; builds gated | Android-first internal rollout: EAS profiles, the notification soft-prompt; M2-prep store items (privacy manifest, in-app account deletion, content reports). First EAS builds wait on the owner-console gates below |
| **M2 (SUP-8)** | **code shipped; store submission gated** | Agents + Inbox + Settings screens, home-screen widget per agent (iOS + Android), Shortcuts / App Intents and Android launcher shortcuts, per-agent push preferences with Open / Review / Snooze, self-host server address, en-CA + fr-CA, dark mode, store readiness |
| M2.5 | next | Play production + Android-only monetization |

## What's here

| Path | Purpose |
|---|---|
| `index.ts` | Entry: defines the background tasks (TaskManager), registers the Android widget renderer + its configuration screen, then `expo-router/entry` |
| `app/_layout.tsx` | Root stack, `AuthProvider`, foreground sync, the push soft-prompt |
| `app/(tabs)/` | **Agents** · **Inbox** (badge = what waits on you) · **Chats** · **Settings** |
| `app/agent/[id].tsx` | Agent detail: status + pause / resume, hand off work, activity feed, open findings (done / snooze / dismiss), pin to launcher shortcuts |
| `app/(tabs)/inbox.tsx` | Approvals and "needs you": Approve (device auth) / Deny staged actions, answer or dismiss questions, open the chat for live waits |
| `app/notification-settings.tsx` | Per-agent categories, quiet hours, show previews, OS permission state |
| `app/server.tsx` | Self-host server address (HTTPS only; `http://localhost` in dev builds), probed via `/api/health` |
| `app/intent/[id].tsx` | Completes an iOS Shortcuts action (verified App Group hand-over) |
| `app/new-chat.tsx` | `digby://new-chat` (Android "New chat" shortcut) |
| `app/chat/[id].tsx` | Chat detail (M0) — now localized and themed |
| `lib/` | Pure, unit-tested logic (`*.test.ts`) + the React/Expo glue (session, push, notifications, widgets, background) |
| `widgets/` | Android widget (react-native-android-widget): renderer, task handler, "Which agent?" screen |
| `targets/widget/` | iOS WidgetKit extension (@bacons/apple-targets) + `_shared/` Swift linked into the app too |
| `plugins/` | Local config plugins: App Intents into the main target; Android static shortcuts |
| `modules/digby-native/` | Local Expo module (Android): SharedPreferences for the widget snapshot, dynamic launcher shortcuts |

## Widgets (one per agent)

Each widget shows one agent: emoji and name, active / paused, open findings,
what waits on you (approvals + questions) and the last activity. Tapping opens
`digby://agent/<id>`.

- **Data:** `GET /api/crossmodel/named-agents/widget-summary` — owner- and
  role-scoped: your own agents, plus (SUP-6) team agents you work with as
  manager or collaborator — for those only your own threads' approvals and
  questions count, never the owner's findings (an org admin's see-only view is
  left out). **Counts only**, `Cache-Control: private, no-cache` + ETag (an
  unchanged summary is a 304). The app turns it into a snapshot (`lib/widget-snapshot.ts`, an
  allow-list: id, emoji, name, status, counts, last activity — **never a token
  or message content**) and writes it to:
  - iOS: App Group `group.ai.digby.mobile` UserDefaults (`ExtensionStorage`),
    then `WidgetCenter` reload;
  - Android: SharedPreferences `digby.widget` (`modules/digby-native`), then
    `requestWidgetUpdate`.
- **Refresh:** on foreground; when a push that changes counts arrives
  (`data.widget = "1"`, sent content-available) — foreground listener or the
  background notification task; and from `expo-background-task` (WorkManager /
  BGTaskScheduler — the OS decides when, at most every ~15–30 min). Sign-out
  writes a signed-out snapshot (no agent data left behind).
- **iOS:** `AppIntentConfiguration` with `SelectAgentIntent` (Edit Widget →
  Agent), small + medium, iOS 17+. **Android:** a 3×2 resizable widget,
  "Which agent?" on add / reconfigure, re-rendered every 30 min (Android's floor).

## Shortcuts

**iOS App Intents** (iOS 17+, `plugins/ios-intents/DigbyAppIntents.swift`,
compiled into the main app; `AgentEntity` in `targets/widget/_shared`):
"Ask Digby" (text → a new chat), "Hand off to [agent]", "Open [agent]",
"Show my approvals". They **open the app to complete**: the session (refresh
token) is NOT shared with any extension or keychain access group. Each intent
writes a one-shot request (`digby.pendingIntent.v1`: id, kind, agent, text,
time) into the App Group and opens `digby://intent/<id>`; the app accepts it
only if the id matches and it is under 2 minutes old, removes it, and runs it
with its normal client. A `digby://intent` link from anywhere else does nothing.

**Android:** static shortcuts "New chat" and "Approvals" (manifest,
`plugins/with-android-shortcuts.js`, English + French labels) and up to three
dynamic shortcuts for **pinned** agents (agent detail → Pin to shortcuts).

**No action approves anything** — not a Shortcut, a widget, a deep link or a
notification. "Show my approvals" opens the Inbox.

## Push (SUP-8)

- **What notifies**, each switchable per agent (account-wide default + per-agent
  override, own agents and SUP-6 team agents you work with) in Settings → Notifications: **findings** (a proactive pass found
  something), **decisions needing you** (owner questions, live ask_user),
  **approvals** (staged actions, ask-mode tool approvals), **finished
  hand-offs** (a run in an agent's conversation finished); plus account-wide
  **finished chat runs**. **Quiet hours** (device time zone) silence all of them.
- **Server-side filtering:** `backend/src/modules/crossmodel/push/mobile-push.ts`
  decides before anything is sent (table `mobile_push_prefs`, migration
  `20261121240000_mobile_push_prefs`; `GET/PUT /api/crossmodel/push/mobile/prefs`).
- **Payloads:** a fixed title and counts by default — never message, question
  or email content. **Show previews** (per user, default off) adds the agent's
  name and a finding's short title.
- **Categories:** `digby.approval` → Review · Snooze 1 hour; `digby.default` →
  Open · Snooze 1 hour. **No Approve / Deny on the lock screen.** Approving is
  in-app only, behind `expo-local-authentication` (Face ID / fingerprint /
  passcode) and the normal API auth (`POST /confirmations/:id/confirm`, which
  executes the server's stored arguments). A phone with no passcode cannot approve.
- **Deep links** for every type: findings → `digby://agent/<id>?tab=findings`,
  approvals / decisions → `digby://inbox?chat=<id>`, finished hand-offs →
  `digby://agent/<id>?tab=activity`, runs → `digby://chat/<id>`.
- **Channels (Android):** `runs`, `agents`, `approvals` (high importance).
- Registration stays silent; the permission ask is the soft-prompt after the
  first completed run, or Settings → Notifications → Turn on.

## Self-host

Settings → Server (or "Use a self-hosted Digby" on sign-in): an HTTPS origin
(a sub-path like `https://example.com/digby` is kept); `http://localhost`,
`127.0.0.1` and the Android emulator's `10.0.2.2` only in development builds.
The app checks `GET <origin>/api/health` answers like a Digby backend, signs
out (a session belongs to one server) and stores the origin in SecureStore.
The build default comes from `EXPO_PUBLIC_API_BASE_URL` (eas.json `base` →
`https://digby.ai`).

## Languages, accessibility, appearance

- **en-CA + fr-CA** (`lib/i18n/`): the device language decides (any French →
  fr-CA). French typography follows the web app (docs/I18N.md): a
  non-breaking space before `: ; ? !`, typographic apostrophes, « » with
  non-breaking spaces — pinned by `lib/i18n/catalog.test.ts`. Widget labels are
  written pre-translated into the snapshot; server-built push copy follows the
  account's saved language.
- **Accessibility:** roles, labels and hints on every control, 44 pt targets,
  live regions for results; text scales with the system font size (no fixed
  text heights).
- **Dark mode:** `lib/theme.ts` palettes follow the system appearance
  (`expo-system-ui` for the Android root view).

## Store readiness

- **Version:** `expo.version` `1.0.0` (marketing version). Build numbers are
  **remote** (`eas.json` `appVersionSource: remote`, production
  `autoIncrement`); `ios.buildNumber` / `android.versionCode` in app.json are
  only the seed for the first EAS build.
- **EAS profiles:** `development` (dev client; iOS simulator), `preview`
  (internal APK), `production` (AAB / App Store; submit: Play internal track as
  a draft). All extend `base` (Node 22, `EXPO_PUBLIC_API_BASE_URL`).
- **Export compliance:** `ITSAppUsesNonExemptEncryption = false` (HTTPS only).
- **iOS privacy manifest:** `PrivacyInfo.xcprivacy` (app) — email, user ID,
  user content, photos, device ID (push token); no tracking. UserDefaults
  reasons `CA92.1` + `1C8F.1` (App Group shared with the widget).
  `targets/widget/PrivacyInfo.xcprivacy` (extension) — collects nothing; `1C8F.1`.
- **Android data safety (Play Console form — fill in from this):**
  | Data type | Collected | Shared | Purpose | Optional | Notes |
  |---|---|---|---|---|---|
  | Email address | Yes | No | Account management, app functionality | No | Sign-in |
  | User IDs | Yes | No | App functionality | No | Account id |
  | Messages / other user content | Yes | No | App functionality | No | Chats, hand-offs, answers; deletable in-app (Settings → Delete account) |
  | Photos | Yes | No | App functionality | Yes | Only images the user attaches |
  | Device or other IDs | Yes | No | App functionality (notifications) | Yes | Expo / FCM push token |
  | App activity: notification settings | Yes | No | App functionality | Yes | Per-agent categories, quiet hours, time zone |
  - Encrypted in transit: **yes** (HTTPS only). Account deletion: **in-app** and by email.
  - On-device only (not collected): the widget snapshot (agent names and
    counts) in SharedPreferences; pinned agents; biometric checks (handled by
    the OS — the app never sees biometric data).
  - Self-host: data goes to the operator's own server, not to Digby.

## Owner-console gates (owner actions; none block code work)

Each needs the owner at a vendor console. The code that consumes each is done.

1. **EAS project** — `eas init` in `apps/mobile` → paste the id into
   `app.json` `expo.extra.eas.projectId`. Unblocks builds and push tokens.
2. **Firebase project + FCM v1 service account (Android push)** — register
   `ai.digby.mobile`, upload the FCM v1 key to the Expo project
   (`eas credentials`). Backend: `FCM_SERVICE_ACCOUNT_JSON` / `_FILE` (optional).
3. **Apple Developer enrollment + APNs .p8 key** — then set `APPLE_TEAM_ID`
   (EAS environment variable; `app.config.js` reads it — the widget extension
   and App Group need it to sign), upload the APNs key (`eas credentials`).
4. **App Group + widget bundle id** — register `group.ai.digby.mobile` and the
   extension id `ai.digby.mobile.widget` (EAS creates them on the first build
   when the account allows it; otherwise in the Apple Developer portal).
5. **App Store Connect app record** — create it and put its id in
   `eas.json` `submit.production.ios.ascAppId` (placeholder today).
6. **Play Console organization account + D-U-N-S number** — $25 one-time;
   then the store listing, content rating and the data-safety form above.

## Release checklist

1. `npm ci` at the repo root; `npx expo install --check` in `apps/mobile` to
   take the latest SDK 57 patch releases (expo-doctor flags 7 patch bumps today).
2. `npx tsc --noEmit` and `npm test` in `apps/mobile`; `npx tsc --noEmit` in
   `packages/api`; `npx expo-doctor`.
3. Backend: run `prisma migrate deploy` (includes `20261121240000_mobile_push_prefs`).
4. Gates 1–5 done; `APPLE_TEAM_ID` set in the EAS environment.
5. `eas build --profile preview --platform android` → install on a device and
   run the on-device battery: sign in (cloud + a self-host URL), Agents / Inbox
   / Chats / Settings in light and dark, French device language, largest font
   size, TalkBack / VoiceOver pass, offline banner, pull to refresh.
6. Push: per-agent switches, quiet hours, previews on / off (lock screen shows
   no content when off), Review / Open / Snooze, every deep link, approving
   requires Face ID / fingerprint / passcode and never works from a notification.
7. Widgets: add on both platforms, pick an agent, counts change after an
   approval / a finding, tap opens the agent, sign-out clears them.
8. Shortcuts: the four App Intents in the Shortcuts app and Siri; Android
   static + pinned-agent shortcuts.
9. `eas build --profile production` (both platforms) → `eas submit` (Play
   internal track draft; TestFlight). Store listing, screenshots, privacy
   answers (manifest + data-safety table above), review notes with a demo account.

## Verification (what CI proves, what only a device can)

CI (`.github/workflows/mobile.yml`, "mobile · typecheck + tests", not required):
`tsc --noEmit` for the app and `packages/api`, the `lib/**/*.test.ts` unit tests
(`node --test` via tsx), and `expo config` evaluation (all config plugins).
`npx expo prebuild --clean` generates the iOS widget target, the App Intents
in the main target, the App Group entitlements, the Android widget receiver /
configuration activity / provider XML and the launcher shortcuts.

**Not verifiable without Xcode / the Android SDK / a device:** Swift and Kotlin
compilation (widget, App Intents, DigbyNative), WidgetKit / App Widget
rendering, App Shortcuts discovery, background task scheduling, notification
action delivery when the app is not running (Snooze may only dismiss if the OS
does not wake the app's JavaScript), Face ID / fingerprint prompts, push
delivery end to end.

## Run it

```sh
# from the repo root (npm workspaces)
npm install
cd apps/mobile
EXPO_PUBLIC_API_BASE_URL=http://<your-dev-backend>:4000 npx expo start
# widgets, App Intents, shortcuts and device auth need a dev client:
npx expo prebuild --clean && npx expo run:android   # or run:ios on a Mac
```

## Typecheck and tests

```sh
cd apps/mobile && npx tsc --noEmit && npm test
```

## License

MIT — see [`LICENSE`](LICENSE). The Digby server this talks to is AGPL-3.0-or-later or commercial; see the repository's [`LICENSE-COMMERCIAL.md`](../../LICENSE-COMMERCIAL.md).
