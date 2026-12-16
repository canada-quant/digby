# Chat settings: templates, reaching a chat, your inbox and your team

In Digby, everything is a chat. A chat can do a few extra things when you want it to. They are all off
until you turn them on, and they all live in the same place: open the chat, open the **side panel** (the
panel button at the top right) and choose **Settings**.

Under the chat's standing instructions you will find, in this order:

1. **Template** — save this chat as a template, or share a template.
2. **Let others reach this chat** — people in a Slack or Microsoft Teams channel, or in a meeting, can talk
   to this chat.
3. **Watch my inbox & calendar** — a few times a day, this chat looks through your mail and calendar for you.
4. **Share with my team** — teammates can use this chat in their own conversation.
5. **Background** — pause or resume the work this chat does on its own.

Each section only shows what your Digby has set up. If your administrator has not set up Slack, for
example, there is no Slack row. (Administrators see "Not set up on this Digby — how" instead, with a link
to **Account → Admin → Setup**.)

## Start from a template

A template is a ready-made start for a new chat: its instructions, starter prompts, files and tool limits.

To use one, choose **Start from a template** under **New chat** in the sidebar, or under the message box on
the home screen. You will see:

- **Your templates** — the ones you saved.
- **Shared with you** — templates people shared with you.
- **Workspace gallery** — templates people published to your workspace.
- **Shared with your team** — chats your teammates shared with your team (see
  [Share with my team](#share-with-my-team)). Picking one opens your own conversation with it.

Pick one and a new chat opens with the template's starter prompts. Every message in that chat follows the
template's instructions and limits. The chat header shows a small "Template: …" chip so you can tell.

## Save a chat as a template

In a chat's **Settings → Template**, choose **Save as template**. You can give it a name (leave it blank to
use the chat's title), say what it is for and add up to four starter prompts, one per line.

The template copies:

- the chat's **standing instructions** (and, if the chat itself started from a template, that template's
  instructions first),
- the **files** that template used (only when they are your own),
- the **tool limits** of the chat (if it had any),
- your **starter prompts**.

It never copies the conversation itself. Saving again makes another template; it does not change the first
one. You can have up to 50 templates.

## Share a template

After saving, choose **Share template**:

- type a person's email to share it with them, or
- choose **Add to the workspace gallery** so everyone in your workspace can start from it.

People you share with can start chats from it. They cannot change it.

## Let others reach a chat

Turn this on when you want other people to be able to talk to a chat — for example a "Billing questions"
chat that answers in your team's Slack channel.

**What people who reach the chat get.** They talk to the chat's instructions with a safe set of tools
(web search, and what the chat has learned for them). They never get your personal memory, your accounts
or your other chats. Anything that needs your approval — sending an email, posting somewhere new — waits
for you, as an approval in your inbox.

**Its own memory.** The first time you turn on any of the things below, the chat gets a protected memory of
its own, kept apart from your personal memory. Your own messages in that chat use it too.

**The name others see.** By default this is the chat's title. You can change it under **Name others see**;
the chat's own title does not change.

### In Slack and Teams channels

Under **Slack channels** or **Microsoft Teams channels**, choose **Add a channel**:

- the workspace id (Slack, starts with T) or your Microsoft tenant id (Teams),
- the channel id (Slack, starts with C) — or, for Teams, paste the channel's link,
- a channel name if you like,
- and how it behaves: **Answer when mentioned**, or **Watch the channel and offer help**.

Then invite the Digby bot to the channel if it is not there yet. To leave a channel, use the **×** next to
it. Only one chat can watch a given channel; any number can answer when mentioned.

### In meetings

Turn on **Meetings** to let this chat join Google Meet, Zoom or Microsoft Teams meetings you send it to. It
always says in the meeting chat that it is an AI taking notes for you, takes notes from the captions,
answers questions put to it in the meeting chat, and posts a summary here afterwards. Turning meetings off
makes it leave any meeting it is in. See [Meetings](MEETINGS.md) for the details.

### Email, WhatsApp and iMessage

These are set up once for your whole account, in **Account → Integrations**. A message from one of them
starts its own chat (one per conversation), so they are not tied to a single chat. The section shows
whether each one is on, with a link to set it up.

## Watch my inbox & calendar

Turn this on and, a few times a day during your working hours, this chat looks through your connected mail
and calendar (and documents, if you choose) and:

- lists deadlines coming up,
- prepares you for meetings,
- surfaces open follow-ups — never drafts or sends emails unless you ask,
- brings you the decisions only you can make, as questions.

You need Google or Microsoft 365 connected in **Account → Integrations** first. The section shows which
sources it can read and how many items it found that are still open. Turn it off at any time.

## Share with my team

If you belong to a team on Digby, you can share a chat with it. Choose the team, leave **Everyone in the
team can use it** on (or off, to allow only people you add), and choose **Share**.

Each teammate uses it in **their own conversation**, with their own accounts, approvals and usage. They
never see your conversation or your memory. To stop, choose **Stop sharing** — everyone else loses access
at once. Ghost chats cannot be shared with a team.

## Pause or stop background work

**Background** shows what this chat does on its own (its schedules) and whether it is running.

- On an ordinary chat, **Pause** pauses its schedules and **Resume** turns back on exactly the ones it
  paused.
- On a chat others can reach, watches your inbox or is shared with your team, **Pause** pauses all of it:
  nothing runs in that chat — scheduled work, messages from others or your own — until you choose
  **Resume**. A reply that is already being written finishes.

**Open schedules** takes you to the chat's Schedules tab, where you can change or remove each schedule.

## Where these settings don't apply

- **Coding sessions** and **supervisor chats** keep their own settings; the sections are not shown.
- **Ghost chats** stay private: they keep Template and Background, but nobody else can reach them and they
  do not watch your inbox.
- **Chats shared with people** (live shared conversations) cannot be reached by others or watch your inbox;
  stop sharing first, or start a new chat for it.
- **Digby Kids** accounts don't have these settings. A kid can start a chat from a template their parent
  shared with them.
- **Guests** (not signed in) don't have them either.

## What happened to "Agents" and "Assistants"?

They were folded into chats:

- An **assistant** is now a **template**. Your assistants are listed under **Start from a template**, and
  chats you started from one keep working exactly as before.
- An **agent** is now a **chat** with these settings turned on. Each of your agents shows up as its own
  conversation, with its channels, meetings, inbox watch and team sharing in that chat's Settings. Old links
  to an agent open its chat with Settings showing; old links to the Assistants page open the template
  picker.

## For administrators: what has to be set up

| Setting | What your Digby needs |
|---|---|
| Slack channels | The Slack bot (see [Inbound channels](INBOUND_CHANNELS.md)) |
| Microsoft Teams channels | The Teams bot (see [Teams bot](TEAMS_BOT.md)) |
| Meetings | The hosted browser service (see [Meetings](MEETINGS.md)) |
| Email, WhatsApp, iMessage | The inbound channels (see [Inbound channels](INBOUND_CHANNELS.md)) |
| Watch my inbox & calendar | Google Workspace or Microsoft 365 sign-in |
| Share with my team | A team (a workspace that is not personal) |

**Account → Admin → Setup** lists each one. The operator switch `NAMED_AGENTS_DISABLED=1` pauses every
chat that others can reach, watches an inbox or is shared with a team, and stops anything new from being
turned on; turning things off keeps working.

## For developers

- REST (signed in): `GET /crossmodel/chats/:id/capabilities`, `POST /crossmodel/chats/:id/capabilities`
  (`{ "kind": … }`), `GET /crossmodel/templates`, `POST /crossmodel/chats/from-template/:templateId` — see
  the [API reference](api-reference.md#chat-capabilities).
- Code: `backend/src/modules/crossmodel/chat-capabilities/`. It holds no business logic of its own; every change
  goes to the service that already did it (templates: the assistants service; reaching a chat, inbox watch
  and team: the named-agents services). Developer notes on those live in the repository at
  `docs/ASSISTANTS.md` and `docs/NAMED_AGENTS.md`.
