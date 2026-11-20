# Digby on your phone (iOS and Android)

The Digby app keeps your agents, your approvals and your chats in your pocket.
It works with digby.ai and with a self-hosted Digby.

> **Availability.** The app is in internal testing. Store releases follow once
> the developer accounts are in place; this page describes the app as it ships.

## Sign in

Open the app and sign in with your Digby email and password. Your session is
kept in the phone's secure storage (Keychain on iPhone, Keystore on Android).

### Use your own (self-hosted) Digby

On the sign-in screen tap **Use a self-hosted Digby** (or, once signed in,
**Settings → Server**) and enter your instance's address, for example
`https://digby.example.com`.

- The address must start with `https://`. (Developers running a local backend
  can use `http://localhost` in a development build only.)
- The app checks that a Digby server answers at that address before it
  switches.
- Changing the server signs you out: a session belongs to one server. **Use
  digby.ai** switches back.

## The four tabs

### Agents

Every agent you created on the web — and team agents shared with you as a
manager or collaborator (marked "Team") — with its status (active or paused),
its open findings, what is waiting on you, and when it was last active. For a
team agent, only your own conversations with it count. Pull down to refresh.

Tap an agent to:

- **Hand off work** — type a task; the agent starts on it (or right after the
  run in progress). Anything consequential it wants to do still waits for your
  approval.
- **Pause / Resume** the agent.
- See its **Activity** (hand-offs, runs, actions, approvals) and its open
  **Findings** from proactive passes — mark one done, snooze it for a day, or
  dismiss it.
- **Open conversation** — the agent's own chat.
- **Pin to shortcuts** (Android) — the agent appears when you long-press the
  app icon.

### Inbox

Everything waiting on you, from Digby and from your agents:

- **Approvals** — actions Digby staged and won't take without you (send this
  email, post this message …). **Approve** asks your phone to confirm it's you
  (Face ID, Touch ID, fingerprint or your passcode) first; **Deny** discards
  the action. Digby runs exactly what it staged — nothing you could change on
  the way.
- **Needs you** — questions and decisions. Tap an option or type an answer, or
  dismiss it.
- A card marked "Digby is waiting in the chat" is a live question in a running
  chat: open the chat to answer it.

If your phone has no passcode, you can't approve from it — approve on the web
instead.

### Chats

Your Digby conversations, with live streaming replies and image attachments.

### Settings

Your account, notifications, the server address, support, account deletion and
the app version.

## Notifications

Turn them on when the app offers (after your first finished chat) or in
**Settings → Notifications**. Then choose:

- **Per agent:** findings, decisions needing you, approvals, finished
  hand-offs. The **All agents** switches are the default; any agent can differ
  (for example, mute one noisy agent's findings).
- **Finished chat runs** (ordinary chats).
- **Quiet hours** — no notifications between two times, in your phone's time
  zone. Nothing is lost: the Inbox still collects everything.
- **Show previews** — off by default. When off, a notification shows a title
  and a count only ("New findings — an agent found 3 new items"), never message
  text or email content. When on, it also shows the agent's name and a finding's
  short title.

Your choices are stored on the server, which filters what it sends — a muted
notification never leaves the server.

Notification buttons: **Review** (approvals — opens the card in the Inbox),
**Open**, and **Snooze 1 hour**. There is no Approve or Deny button on the lock
screen, on purpose: approving always happens in the app, after your phone
confirms it's you.

## Home-screen widgets

Add a **Digby agent** widget to your home screen — one per agent:

- **iPhone (iOS 17+):** long-press the home screen → **+** → Digby → choose a
  size → add. Long-press the widget → **Edit Widget** → pick the agent.
- **Android:** long-press the home screen → **Widgets** → Digby → drag it out,
  then pick the agent. Long-press it later to choose another.

The widget shows the agent's emoji and name, active or paused, open findings,
what waits on you, and its last activity. Tap it to open the agent.

Widgets update when you open the app, when a notification about that agent
arrives, and in the background when your phone allows it. They show names and
counts only: no messages, no email content, and no login details are stored
where the widget can read them. Signing out clears them.

## Shortcuts and Siri (iPhone)

In the Shortcuts app (or by asking Siri) you'll find:

- **Ask Digby** — your question becomes a new chat.
- **Hand off to agent** — give one of your agents a task.
- **Open agent**
- **Show my approvals**

Each one opens Digby to finish, so your session never leaves the app.
None of them can approve anything — "Show my approvals" opens your Inbox.

## Android shortcuts

Long-press the app icon for **New chat**, **Approvals**, and any agents you
pinned (agent → **Pin to shortcuts**, up to three).

## Language and appearance

The app follows your phone's language: English, or Canadian French for any
French setting. It follows your phone's light or dark appearance and its text
size.

## Privacy at a glance

- Your session token stays in the phone's secure storage and is never shared
  with widgets or shortcuts.
- Notifications carry titles and counts unless you turn on previews.
- Widgets keep agent names and counts on the phone only.
- Approving needs your phone's own authentication and your signed-in session.
- Delete your account from **Settings → Delete account** (your password
  confirms it).

## Troubleshooting

- **No notifications:** check **Settings → Notifications** (and that
  notifications for Digby are on in your phone's settings), quiet hours, and
  the agent's switches.
- **Widget shows "Open Digby to sign in" or old numbers:** open the app once;
  background updates depend on your phone's battery settings.
- **"No Digby server answered at that address":** check the address (including
  `https://`) and that your instance is reachable from your phone.
- **"Set a passcode on this phone to approve from it":** add a passcode or
  biometrics in your phone's settings, or approve on the web.
