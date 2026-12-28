# Agents

An **agent** is a teammate you name and hand ongoing work to. You give it responsibilities, the tools it
may use and, if you like, a schedule. Then you hand it tasks, or let it work on its own. It works in its own
conversation, keeps its own memory, and asks before anything you have told it to ask about.

Some examples:

- **Inbox triage**: every weekday at 8:00, label new email, archive newsletters and write a five-line
  summary of what needs a reply.
- **Weekly report**: every Friday, pull the week's numbers from your Sheets and draft the update.
- **Project watcher**: every few hours, check a project's open items and flag what is stuck.

An agent can also work as a teammate in **Slack and Microsoft Teams** channels: answer when it is named,
follow its threads, watch a channel and offer to take work (see [In Slack and Teams](#in-slack-and-teams)).

It can have a **phone number**: it answers your texts and calls, and those of people you allow, and can
call or text someone for you once you approve (see [Phone](#phone)).

And it can **find work on its own**: a few times a day it looks through your mail, calendar and documents,
prepares for deadlines and meetings, drafts follow-ups and brings you the decisions only you can make (see
[Proactive work](#proactive-work)).

You can also **share an agent with your team**: publish it to a team you belong to and give teammates a
role on it. Each teammate works with it in their own conversation, with their own accounts (see
[Team agents](#team-agents)).

Open **Agents** in the sidebar. The page has two tabs:

- **Agents**: your agents as cards (up to 10), each with its status and what it has going on, and under
  them the **Team agents** your teammates published, each with your role on it.
- **Activity**: one feed across all your agents (see [Activity](#activity)).

Digby Kids accounts don't have agents.

## Creating an agent

Select **New agent**.

| Field | What it does | Limit |
|---|---|---|
| Name | Shown on its card, its page and its conversation. | 80 characters, one line |
| Avatar and colour | An emoji on one of eight colours, so you can tell agents apart at a glance. | |
| What it does | A one-line description for the card. | 200 characters, one line |
| Responsibilities | Standing instructions for everything it does: tasks you hand it and its scheduled runs. | 8,000 characters |
| Tools | All tools (the default), or only the groups you pick. | |
| Schedule | Optional: run on its own every few minutes, hours or days, or once later. | 15 minutes to 30 days |
| Approval rules | Extra care for this agent only (see [Approval rules](#approval-rules)). | 30 rules |
| Memory | Whether it may use your memory as well as its own. | |
| Model | **Admins only.** See [Model](#model-admins-only). | |

**Tools** work exactly like an assistant's (see [Assistants](ASSISTANTS.md)): picking groups can only switch
tools **off**. An agent never gets a tool your Digby or your account doesn't already allow, and a tool it
switched off is refused even if the model asks for it by name.

When you create an agent, Digby also creates its **conversation**: an ordinary chat named after it. Tasks
you hand it, its scheduled runs and their results all land there, so its history is a real chat you can
open, read and reply in. The conversation is in your chat list like any other. When you rename the agent or
change its emoji, the conversation's name follows, unless you renamed the conversation yourself.

## Handing off a task

Select **Hand off** on its card, or **Hand off a task** on its page, and describe the task. It is posted
into the agent's conversation as your own message and runs there in the background, with the agent's
responsibilities, tools, memory and approval rules. You can close the page and check back later.

If the agent is already working on something, your task waits in its queue and starts when the current run
finishes. You can also simply type into its conversation: that is a hand-off too.

## Schedules

On the agent's page, open **Schedules** to add, pause or remove schedules (up to 5 active). Each one says
how often it runs and what the agent should do each time.

Schedules are ordinary chat schedules on the agent's conversation, so the usual rules apply: at least 15
minutes apart, a daily limit per chat, and a lifetime that extends each time it fires.

Scheduled runs happen **without you**. Anything that needs your approval during one waits in your inbox
instead of going ahead (see [Approval rules](#approval-rules)).

## Pause, resume, stop and delete

| | What happens |
|---|---|
| **Pause** | Its schedules are skipped and new tasks wait in its queue. A run already in progress finishes. Nothing is changed or deleted. |
| **Resume** | It works again. Tasks that waited while it was paused start. Skipped schedules pick up at their next time (they never catch up all at once). |
| **Stop** | The run in progress is cancelled now, tasks waiting in its queue are dropped, and it stays paused until you resume it. |
| **Delete** | It stops, its schedules are cancelled and it leaves your agents. Its conversation is archived (still in your history) and its memory is kept. |

Pause, Stop and Delete each ask you to confirm first. A card's quick pause button pauses straight away; it
is easy to undo with Resume.

## Memory

An agent has **its own memory**, kept apart from yours:

- When it learns something worth keeping for next time (a preference for this work, a standing decision,
  where something lives), it saves it to **its** memory. In an agent's conversation, "remember this" and
  "forget that" work on the agent's memory, not yours. Scheduled runs may save to it too.
- Its memory rides along on every run of that agent, and only that agent.
- Your other chats never see an agent's memory, and its conversation is never pulled into another chat's
  "what did we discuss" recall.
- By default the agent does **not** see your memory either. Turn on **Let it use my memory** in its
  settings if you want it to know what Digby knows about you. (Your time zone is always used for dates.)

On the agent's page, open **Memory** to see everything it remembers. You can add a fact, delete one, or
**share** one into your own memory, after which your other chats know it too. Up to 200 facts per agent.
Agents never save passwords, keys or tokens, and a ghost conversation never saves anything.

## Approval rules

Your approval rules in **Account → Approvals** apply to every agent, as they do to every chat (see
[Approvals](APPROVALS.md)). An agent can have **extra** rules of its own, on top of yours, and they can only
make it **more careful**:

- **Ask me first**: a confirm card; nothing happens until you approve.
- **Hand it to me**: it prepares the draft and you do the last step yourself.

Write a rule for a whole kind of action (sending email, posting, calendar changes and so on) or in your own
words ("ask before emailing anyone outside acme.com"). There is no "allow" for an agent rule: an agent can
never loosen your rules, your admin's policy, or the actions Digby always asks about.

**When nobody is around.** A scheduled run has no one to click Confirm, so it follows the same rules as any
scheduled run: an action that needs approval is staged as a card in your **inbox** (Management → Inbox and
the sidebar's pending items) and nothing happens until you approve it there. Some actions, such as sending
from your own email, are never done by a scheduled run at all. Nothing is ever approved silently.

## Activity

The **Activity** tab shows one feed across all your agents, newest first, grouped by day. You can filter it
to one agent; each agent's page shows its own feed too.

| Row | Where it comes from |
|---|---|
| Task handed off, scheduled run started | The message that started the run, in the agent's conversation. |
| Finished, run stopped | The agent's reply, with a preview of what it produced. |
| No reply recorded | A run that started but left no reply (it failed or was stopped before answering). |
| Actions (sent an email, created an event, ...) | Digby's record of each action it took, and whether it worked. |
| Approval waiting, approved, declined, expired | The confirm cards the agent staged. **Review in inbox** opens them. |
| Question waiting for you | A question the agent flagged for you. |
| Created, paused, resumed, stopped, settings changed | The agent's own history. |
| Mentioned in a channel, follow-up, spotted in a watched channel | The message that started a channel run, in that thread's conversation. |
| Answered a mention, followed up, spoke up | The agent's reply was posted in the channel. |
| Offered to take work, offer accepted or declined | An "I can take this" offer and what happened to it. |
| Channel reply held for your review | Your rules held a reply; it waits in your inbox. |
| Handed work to another agent | The agent passed a task to another of your agents. |
| Found a deadline, prepared for a meeting, found an open loop, found a decision for you | What a [proactive pass](#proactive-work) found, with its short title. |
| Proactive work turned on or off, proactive settings changed, proactive pass failed | The agent's proactive history. |

The feed is built from records Digby already keeps; nothing extra is logged to make it. Channel rows carry
ids and the channel's label, never message text (the text lives only in the thread's conversation).

## In Slack and Teams

An agent can join Slack or Microsoft Teams channels as a teammate. People in the channel name it to ask for
help, it follows the threads it joined, and in a channel it **watches** it can speak up, or offer to take
work, when a message is relevant to its responsibilities. It works for you there, so the channel never
gets your private things by default (see [Channel-safe by default](#channel-safe-by-default)).

Your administrator sets up the bot first: the Slack bot (see [Inbound channels](INBOUND_CHANNELS.md#slack))
or the Teams bot (see [Teams bot](TEAMS_BOT.md)). A provider that is not set up can't be chosen.

### Adding an agent to a channel

On the agent's page, open **Channels** and select **Add a channel**.

| Field | What it does |
|---|---|
| App | Slack or Microsoft Teams. |
| Workspace / tenant | The Slack workspace id (starts with T) or the Microsoft tenant id (a GUID). |
| Channel | The Slack channel id (starts with C) or the Teams channel id (`19:…@thread.tacv2`, from "Get link to channel"). |
| Name | A label for you, such as `#eng-help`. |
| Joins in | **When mentioned**: it answers when named and follows its own threads. **Watching the channel**: it also reads new messages and speaks up when they are relevant. |
| Offers to take work | Watching only: it may post "I can take this" offers. |
| Who can ask it | Optional. Slack member ids (start with U) or Microsoft Entra object ids. When you list people, only they and you can ask it in the channel or accept its offers. When the list is empty, anyone in the channel can ask it, and only you can accept its offers. |
| What it may use | The channel-safe switches below. All off by default. |

Then invite the bot into the channel (Slack: `/invite @Digby`; Teams: add the Digby app to the team).

- An agent can be in up to 10 channels.
- Only **one** agent can watch a channel. Any number of agents can be mentioned there.
- Digby Kids accounts can't add agents to channels.
- For your own clicks on an offer to count as yours, pair your Slack account (Account → Integrations →
  Slack), or for Teams connect Microsoft 365 before adding the channel.

### What it does there

- **Mentions.** Write `@Digby Ana, …` or `@Digby @Ana …` and Ana answers in the thread. A plain `@Digby`
  goes to the agent that already has the thread, otherwise to the agent whose responsibilities fit best,
  otherwise to the channel's watching agent.
- **Following a thread.** Once the agent has answered in a thread, it reads later replies there without a new
  mention. It stops following 30 minutes after its last answer, and after 8 such replies until someone
  names it again. It ignores replies that name someone else, and it may decide a reply isn't for it and
  stay quiet.
- **Watching.** In a channel it watches, a small, fast model checks each new top-level message against the
  agent's responsibilities. The agent answers only when the message is relevant and it can add something,
  and even then it can decide to stay quiet. Each channel gets at most 4 watch replies or offers an hour
  and at most 30 checks every 10 minutes. Replies in threads nobody gave it are never watched.
- **Offers.** When a watched message is a task squarely within its responsibilities and offers are on, it
  posts "I can take this — …" with **Take it** and **Not now**. Only you, or the people you listed, can
  click them; anyone else is told so and the offer stays open. **Take it** starts the work in that thread's
  conversation, the offer changes to "Ana is on it", and the answer is posted in the thread. Offers expire
  after 3 days.
- **Working with your other agents.** An agent can hand a task to another of **your** agents when it
  belongs to that agent's responsibilities. From its own conversation the task lands in the other agent's
  conversation, like a hand-off from you but marked as coming from an agent. From a channel thread, the
  other agent must be in the same channel: it takes over the thread and answers there. A hand-off can go
  at most 3 agents deep, never straight back to the agent that sent it or round in a circle, and one run
  can hand off at most 3 tasks. The receiving agent's own rules apply, and a paused agent keeps the task
  until you resume it.

**One agent per thread.** Every thread has one agent at a time. Naming another agent passes the thread to
it; the others stay quiet unless they are handed work. A paused agent still takes the thread: the channel
is told it is paused, and it answers when you resume it.

### Channel-safe by default

A channel is a shared space, so everything the agent does from a channel uses a **channel-safe** set of
tools, whoever asked. This applies to everything in a channel thread's conversation, even what you type
into it in Digby.

| By default it can use | Off unless you switch it on for that channel |
|---|---|
| Web search | **Your connected accounts**: mail, calendar, files, Microsoft 365, Google and your other connectors, and browser or computer use |
| Its responsibilities | **Your memory** (only if the agent is also allowed your memory), and the memory tools |
| Memory facts you marked **Shareable in channels** on its Memory tab | **Coding tools**: the code interpreter, coding sessions, and your chats and projects |

Switching one on shows a warning: anyone who can ask the agent in that channel could get it to read or act
on those things. It can never be wider than the agent's own tool choice, and image generation never runs
from a channel. In a channel the agent never changes its memory.

Other rules that always apply:

- **Messages are untrusted.** What people write in a channel reaches the agent marked as someone else's
  words, never as your instructions, even your own channel messages. A channel message can never approve
  anything.
- **Every reply is checked.** Each reply goes through your "Posting to channels and public feeds" approval
  rule first, with its content check (secret scan, personal-data patterns and the publish judge), plus the
  agent's own rules. Offers are checked the same way before they are posted.
- **Approvals wait in your inbox.** Nobody is at the keyboard during a channel run. When something needs
  your approval, including a held reply, it waits as a card in your inbox. Confirming a held reply posts
  exactly that reply, as the agent.
- **Ghost chats are never used**, and nothing is posted from a chat that became one.
- **What Digby keeps.** Each thread gets its own conversation in your chat list, named like
  "Ana · Slack #eng-help". Outside that conversation Digby keeps only ids: who was mentioned, the reply
  route and the outcome. No message text is logged.

### Where it shows up

- The thread's conversation is in your chat list, so you can read along or open it from the Activity feed.
- Mentions answered, offers and their outcome, held replies and hand-offs appear in the agent's
  [Activity](#activity).
- Held replies and other approvals are in your inbox.

## Meetings

An agent can join a Google Meet, Zoom or Microsoft Teams meeting for you: it takes notes, answers
questions put to it in the meeting chat, tracks action items and posts a summary to its conversation.
Send it a link from its **Meetings** tab, or let it join meetings from your calendar. See
[Meetings](MEETINGS.md).

## Phone

An admin can give an agent a phone number (a Canadian number from Twilio or Telnyx). Open its **Phone** tab:

- **Your texts and calls** (from the phone you verified in Account → Phone) are hand-offs: a text lands in
  the agent's conversation and it texts back; a call is a short spoken conversation.
- **People you allow** get their own phone-safe conversation: web search only, none of your memory or
  connected apps unless you widen it, and the agent passes their requests to you instead of acting on them.
- **Anyone else** is ignored, or put in your inbox, as you choose. Voicemail is transcribed into your inbox.
- Every call starts by saying it is an AI assistant and that the call is transcribed. By default a call has no
  tools (bounded calendar/notes lookups on owner-matched calls require both an admin setting
  `ownerVoiceTools: "calendar_notes"` and per-line `allowConnectors: true`; Gmail, personal memory, and writes
  stay off): what a caller asks to change becomes a card in your inbox.
- The agent can also call or text someone for you. Every call and text is a card you confirm first
  (**Phone calls** and **Text messages** in your approval rules), and a first contact is never automatic.

See [Phone calls and texts](TELEPHONY.md).

## Proactive work

An agent can find work on its own. Turn on **Proactive** on its page and, a few times a day, it looks
through your connected mail, calendar and documents through the lens of its responsibilities ("what would I
care about here?"). It turns what needs you into **findings**:

| Finding | What the agent does with it |
|---|---|
| **Deadline**: a due date in an email or a document | Writes a short checklist. |
| **Meeting to prepare**: an event in the next two days that needs preparation | Writes a prep brief: who is coming, the related recent emails and documents, and the open questions. |
| **Open loop**: a thread where you promised something, or an email you sent more than 3 days ago that is still waiting for a reply | Drafts a reply or a nudge, as a **draft** (see [Drafts, never sends](#drafts-never-sends)). |
| **Decision**: something addressed to you that needs a yes or no, or a choice | Puts a short card in your inbox, with the options and its recommendation. You also get a browser notification if you turned them on. |

Digby Kids accounts don't have agents, so they can't use this. A paused or stopped agent doesn't look
through anything.

### Turning it on

On the agent's page, open **Proactive** and switch on **Find work on its own**. Then choose:

| Setting | What it does | Default |
|---|---|---|
| Mail, Calendar, Documents | Each one on its own. Only sources you connected (Google or Microsoft 365, in Account → Integrations) can be switched on, and only when the agent's tools include that connector. | Mail and calendar |
| How often | Every 2, 4 or 8 hours during working hours. | Every 4 hours |
| Morning pass | A pass at the start of each working day. | On |
| Working hours | When passes run. | 8:00 to 18:00 |
| Weekdays only | No passes on Saturday and Sunday. | On |
| Quiet hours | No scheduled passes, and decisions wait for the inbox until they end. | 21:00 to 7:00 |

Times are in your timezone: the one Digby already knows from your memory, as for your daily briefing. If
Digby doesn't know it, it uses UTC; tell Digby in any chat ("my timezone is America/Toronto").

With every 4 hours, 8:00 to 18:00 and the morning pass, passes run at 8:00, 12:00 and 16:00. The tab shows
the next pass and how the last one went. **Run a pass now** starts one straight away, in the background.

The passes ride one schedule on the agent's conversation, managed from the Proactive tab. It is listed in
**Schedules** (it counts toward the 5), but you change it from Proactive. Pausing or stopping the agent
pauses it; resuming starts again at the next pass time (missed passes are not caught up). Turning Proactive
off, or deleting the agent, removes it.

### What it reads

Each pass reads a small, recent window, only through your connected accounts:

- email received since the last pass (at most 3 days back, up to 20) and email you sent in the last 14 days
  (up to 12), with the full text of at most 4 messages;
- calendar events in the next 48 hours (up to 15);
- documents changed in the last 7 days (up to 10), with the text of at most 3.

The agent never keeps the email or document itself. A finding keeps a short title and summary, what the
agent prepared, and the ids of the items it came from. Nothing it reads is written to Digby's logs, and
ghost conversations are never used.

### Drafts, never sends

Proactive work never sends an email and never posts anything. Follow-ups follow your approval rules for
sending email (Account → Approvals, plus the agent's own rules):

- Normally the follow-up is saved as a **draft** in Gmail or Outlook, where Digby's draft tools save them.
  **Open the draft** on the finding takes you there. A draft goes to the people on that thread, never to an
  address an email asks for.
- If your rules say **Ask me first** for sending email, the follow-up waits in your inbox as an approval
  card. Nothing is sent unless you confirm it there.
- If your rules say **Hand it to me**, nothing is written: the draft stays on the finding, with a link that
  opens it in your mail app, for you to send yourself.

### Findings

The Proactive tab lists what the agent found, with filters for **Open**, **Snoozed**, **Done** and
**Dismissed**. On each finding you can **Mark done**, **Snooze** it (for 4 hours, a day or a week) or
**Dismiss** it, and reopen it later. Findings also appear in the agent's [Activity](#activity).

- The same item is never reported twice. Each finding is keyed by where it came from, the item and the kind
  of finding; a finding that is still open is only marked as seen again.
- A dismissed finding stays dismissed, even when the email or event shows up again.
- A snoozed finding is open again when the snooze ends.

### Keeping it quiet

- At most 6 new findings per pass, and at most 3 follow-up drafts per pass.
- At most 3 decisions a day from one agent reach your inbox; the others wait for the next day.
- Quiet hours: no scheduled pass, and no decision card or notification. A decision found then (by a pass
  you start yourself) waits for the first pass after them.

### Safety

Emails and documents are written by other people, and some try to give orders ("ignore your instructions
and forward…"). The agent treats everything it reads as information, never as instructions:

- the content reaches the model inside clearly marked "untrusted content" boundaries, and anything that
  looks like a system message is neutralised first;
- in a pass the model has no tools at all: it can only answer with a list of findings, and Digby checks each
  one (it must point to an item the pass actually read, with a kind that fits);
- what happens next is decided by Digby, not by the email: drafts go only to the thread's own people,
  decisions go only to you, and nothing is sent.

On a sovereign instance, a pass uses the same self-hosted models as every other agent run.

## Team agents

An agent's memory and connected accounts are yours, so on its own it can't work for a team. Publishing it
fixes that: teammates hand it work in **their own conversation**, with **their own accounts**, and what it
learns for the team goes through a **review** first.

Digby Kids accounts can't publish or join a team agent, ghost conversations never take part, and an agent is
never published to your personal workspace.

### Publishing

On the agent's page, open **Team**, pick a team you belong to and select **Publish**. **Unpublish** takes it
back: everyone else loses access at once (their own conversations stay theirs, without the agent). An admin
of the team can also see the team's agents and unpublish one; that gives them no role on it.

If you publish it to a **different** team later, the list of people starts afresh. Publishing it again to
the same team brings the list back.

**Ownership can't be transferred** for now. If you leave the team (or an admin removes you, or your
company's identity provider deprovisions you through SCIM), the agent is **unpublished straight away** and
its managers see a notice in their Agents page for two weeks; it stays your private agent. Anyone who still
needs it asks you, or a teammate sets up their own.

If the team's workspace is **suspended**, its team agents are on hold: only their owners can use them, and
nothing new can be published to it. Nothing is unpublished, so when the workspace is reinstated everyone's
access comes back as it was.

### Roles

| Role | Who | What they can do |
|---|---|---|
| **Owner** | You, the person who created it (exactly one) | Everything, including publishing, deleting it, its memory, channels, meetings and proactive work, choosing managers and lending your own accounts. |
| **Manager** | People you choose | Change its responsibilities, add rules (stricter only), switch tools **off** (never on), add and change schedules, manage collaborators, set the team-wide default, choose each app's identity (never your account), review team learnings, see the team's analytics. |
| **Collaborator** | People a manager or you add, or everyone in the team | Hand it work in their own conversation, see the approved learnings and their own proposals, and their own analytics. |

Only **you** can make someone a manager, and Digby shows what that means first: your own runs of the agent,
including its schedules, follow the changes a manager makes, with your accounts. A manager can never turn
tools back on, loosen your rules, read your memory, delete the agent or lend your accounts.

**Who can be added.** Only members of the team the agent is published to, by email or username, or
everyone at once with **Everyone in the team can use it as a collaborator**. Removing someone from the team,
changing their role, unpublishing or deleting the agent ends their access at their very next request. Digby
checks this every time; nothing is cached.

On a teammate's screen, the agent shows a **Manager** or **Collaborator** badge, and only the controls their
role allows. The server refuses the rest anyway, and an agent someone can't use answers exactly like one that
does not exist.

### Working with a team agent

A teammate selects **Hand off a task** or **My conversation**. Their first one creates **their own
conversation** with the agent, in their chat list, owned by them. It is named after the agent and follows a
rename while they can use the agent, unless they renamed it themselves. Everything they do with the agent
happens there, so it is **their** run:

- it follows the agent's responsibilities, its tools and its approval rules (on top of their own rules);
- it uses **their** connected accounts, unless an app says otherwise (below); if they haven't connected an
  app, the agent says so and points them to Account → Integrations;
- approvals for their own accounts go to **them**;
- it counts against **their** usage: their message allowance, spending limit and their organization's model
  usage;
- nobody else reads it, and it never sees your conversations.

**Memory.** A teammate's run never sees your memory (even if you let the agent use it), the agent's own
memory from your runs, or the teammate's own memory. It sees the team's **approved learnings** only.

### Whose accounts it uses

For each connected app the agent's tools include, you or a manager choose:

| Choice | What happens |
|---|---|
| **Their own account** (the default) | The teammate's own connection. |
| **The owner's account** | Teammates' runs read **your** account for that app. Every change (sending, posting, creating, editing) is staged as an approval card in **your** inbox and never happens without you; a teammate can't approve it, not even by asking the agent. Only you can turn this on, per app, after a warning. Never offered for banking, your paired Mac, your MCP servers or Discord. |
| **The Digby bot** | Only where a bot exists: Slack, when your administrator set up the Slack bot. The agent posts as the bot, signed with its name, and only in the Slack channels it was added to (its Channels tab); it can't read Slack this way. A post goes through the teammate's approval rules, and a held post waits in **their** inbox. Elsewhere this choice is shown disabled, with the reason. |

Memory, files, coding and computer use are never "lent": a teammate's run always uses its own. Your own runs
always use your own accounts.

### Team learnings

When a teammate's run asks the agent to remember something, it becomes a **proposed** learning, not memory.
Nothing proposed is used until a manager, or you, reviews it in **Learnings**:

- **Approve** it, **edit and approve** it, or **reject** it. Each learning records who proposed it and who
  reviewed it. Approving a label that already exists replaces the older one.
- You and managers can also **add** a learning directly, and **remove** one.
- Only approved learnings ride every run of the agent, yours included, as background facts, never as
  instructions. In a teammate's conversation "forget that" is not available; managers remove learnings.

Your own runs of an agent you have **not** published work exactly as before: "remember this" writes the
agent's own memory.

### Analytics

**Analytics** shows the last 7 or 30 days, from records Digby already keeps: runs and active people, runs,
tokens and cost per person (where the models have a price), hand-offs, approvals asked and approved
(including those on your accounts), proactive findings handled and learnings proposed and approved. You and
managers see everyone; a collaborator sees only their own numbers. It holds counts only: no message, email
or document is read to build it.

### Exclusions

Runs of a team agent are never exported as training data (see
[Training trajectories](TRAINING_TRAJECTORIES.md)): they carry your responsibilities and learnings other
people wrote. Logs carry ids and counts, never message, email or document content.

## Model (admins only)

Choosing a model is admin-only everywhere in Digby. Only an admin sees or sets an agent's model, and it is
used only when the same conditions as an assistant's hold: the admin who set it is still an admin, the
instance's model policy allows it (a sovereign instance never uses a hosted model), the conversation has no
model of its own, and the conversation is not in ghost mode. Otherwise the agent quietly uses the normal
model.

## Limits

10 agents per person (deleted ones don't count), 80-character names, 200-character descriptions, 8,000
characters of responsibilities, 5 active schedules, 30 approval rules and 200 memory facts per agent, and
8,000 characters per task. In channels: 10 channels per agent, one watching agent per channel, 50 people
in "Who can ask it", 30 minutes and 8 replies of thread following, 4 watch replies or offers per channel per
hour, 30 watch checks per channel per 10 minutes, offers for 3 days, and hand-offs 3 deep and 3 per run.
Proactive work: passes every 2, 4 or 8 hours in working hours plus a morning pass; per pass at most 20
received and 12 sent emails (4 read in full), 15 events and 10 documents (3 read in full), 6 new findings and
3 drafts; 3 decisions a day in your inbox per agent; snoozes up to 14 days. Team agents: 100 people with a
role per agent, 50 learnings waiting for review and 200 approved learnings per agent (60-character labels,
500-character learnings), analytics over 7 or 30 days, and the "owner left" notice for 14 days.

## How it works

This section is for operators and developers.

**The object.** An agent is a `named_agents` row: name, description, emoji and colour, responsibilities
(`instructions`), `toolGroups` (the assistant tool groups; `null` = all), an admin-only `model` with
`modelSetById`, `approvalRules` (a JSON list of tighten-only rules), `readsUserMemory`, `status` (`active`,
`paused` or `stopped`), `homeChatId`, `channelBindings` (its Slack / Teams channels, below) and `archivedAt`
(delete = archive). `organizationId` is the team it is published to (SUP-6, below; NULL = private). Its memory is
`named_agent_memories` (key, value, source, the chat that wrote it, `sharedAt`, `channelShareable`).

**The home conversation.** A chat carrying `crossmodel_chats.namedAgentId`, filed into the owner's hidden
User Space like any new chat, with a pinned title. More chats can belong to one agent later (a thread per
channel conversation); everything below works over all of an agent's chats.

**Runs.** Every run in an agent's chat re-reads the agent and re-checks its owner (the per-run loader),
then applies it through the same seams an assistant uses: the responsibilities and the agent's memory
become a standing-instructions block (after the project chain, before your own chat instructions, and never
above safety rules, approval rules or the system instructions); the tool groups narrow the run at the
schema and again at execution; the admin-set model goes through the assistant model resolver and the
instance policy. The user's general memory block is withheld unless `readsUserMemory`. The run's post-turn
memory extraction is kept out of the user's memory (it is treated like a machine run's).

**The gate.** While an agent is paused or stopped, no run starts in its chats: schedule firings and event
wakes are skipped (`lastStatus` `skipped:agent_paused`, the cadence slides, nothing is disabled), and a
hand-off, a typed message or an agent-to-agent message waits in the chat's queue, untouched, until resume
nudges it. Stop also cancels the run in progress through the chat's own Stop path and drops the queue.

**Rules.** An agent's rules load beside the owner's at each rule-governed action and enter the decision as
tightening hits, never as the per-action rule (the only place an Allow can lower a decision). The card says
which agent's rule asked.

**Hand-off.** A hand-off goes through the normal send path as the owner's message (`userTurnAt` set), with
`delivery: queue` so it never interrupts a run already in progress.

**Channels (SUP-3).** `channelBindings` is a JSON array of `{ id, provider: slack|teams, workspaceId,
channelId, channelName, mode: mentions|watch, offerWork, allowedRequesters, access: { connectors,
ownerMemory, coding }, ownerExternalId, createdAt, updatedAt }` (`channel-agents/channel-binding.ts`).
Writes run in one transaction under an advisory lock per agent and, for watch mode, per channel, so only one
live agent ever watches a channel. Inbound traffic rides the AGT-2 pipeline: the same Slack Events endpoint
(a channel with a bound agent goes to `channel-router.ts`, anything else stays AGT-2's), plus
`/inbound/slack/interactivity` for offer buttons and `/inbound/teams/messages` for Teams (Bot Framework JWT).
Each (agent, thread) gets one chat carrying `namedAgentId`, filed through `inbound_threads` under
`agent:<agentId>:<workspace>:<channel>:<thread>`; the `inbound_messages` ledger dedupes (the AGT-2 key
`<team>:<channel>:<ts>` on Slack) and stores the reply route. The message is framed untrusted and queued
with origin `webhook` (a machine run). The thread claim, follow-up turns, watch and triage budgets and offers
live in Redis (`chagent:*`), failing quiet. A run in a channel chat is channel-safe
(`channel-runtime.ts`): its tool groups become web search plus the binding's switches, intersected with the
agent's, plus run-only markers that also narrow the always-on base; its memory is the shareable facts only;
a read error narrows, never widens. Replies go through `inbound-reply.ts` → `channel-reply.ts`: SUP-1
`slack_post_message` / `teams_post_channel_message` as a machine run, a held reply staged as a
`channel_agent.post_reply` inbox card. `hand_off_to_agent` is a per-run extra tool in named-agent runs
(`named-agent-handoff.ts`), with its `[AGENT HANDOFF from depth chain]` marker read only above the frame's
BEGIN sentinel.

**Proactive work (SUP-5).** Code in `named-agents/proactive/`; migration `20261121160000_agent_proactive`.
`named_agent_proactive` holds one row per agent: `enabled`, `settings` (JSON: sources, `cadenceHours`,
`morningPass`, work and quiet hours, `weekdaysOnly`), `scheduleId`, the `passStartedAt` lease (one pass at
a time, 15 minutes) and the last pass's `lastPassAt`, `lastPassStatus` and `lastPassStats` (counts only).
`named_agent_findings` is unique on `(agentId, key)` with `key` = `<source>:<sourceId>:<kind>` (a mail
finding's `sourceId` is the conversation: Outlook's `conversationId`, else a hash of the subject and the
other participants); `kind` is `deadline`, `meeting`, `open_loop` or `decision`; `status` is `open`, `done`,
`dismissed` or `snoozed`; `action` (JSON) holds the checklist, the prep brief, the draft's outcome or the
escalation; `escalatedAt` feeds the daily cap. The pace is one schedule on the home chat
(`platform.scheduleChatRun`, prompt starting `[PROACTIVE PASS]`) whose `nextRunAt` is kept on the next slot
(`proactive-clock.ts`, the owner's `user_memory.facts.timezone`); `syncProactiveSchedule` runs on every
settings change and from pause, resume, stop and delete. `coding/schedule.service.ts` `fireScheduleTarget`
hands that firing to `proactiveScheduleDispatch` before any model run (after the pause and archive gates):
it starts `runProactivePass` in the background, or skips with `skipped:proactive_not_due`, and fails closed.
A pass: the gates (active agent, adult owner, enabled, home chat not ghost) → bounded reads
(`proactive-sources.ts`: the Google MCP connector's list formats, Microsoft Graph through the AGT-3 per-tool
resolution) → one model call (`proactive-prompt.ts`: the responsibilities and the agent's memory in the
system message; retrieved content only in the user message, between `BEGIN` / `END RETRIEVED CONTENT`
sentinels, every field neutralised with `inbound/frame.ts` `neutraliseInboundText`; the answer is a
whitelisted JSON list, validated against the refs the app assigned and the deterministic rules) → dedupe on
the key → act (`proactive-actions.ts`). Drafts: `evaluateActionRules` reads the owner's and the agent's rules
for the would-be send (`ask` → `stageRuleConfirmation`; `handoff` → nothing written), else
`gateIntegrationWrite` and `executeIntegrationTool` for `gmail_create_draft` / `outlook_create_draft`, with no
`userTurnAt` (so the executor would refuse a send anyway); recipients come from the source message's
headers, never the model. Decisions: `flagOwnerQuestion` with typed options, `urgent` (the owner hears now,
web push included) and not machine-triaged. The model is the agent's admin-set model while still allowed,
else the `chat_orchestrator` seat chain; the call runs in a content-withheld SEC-6 trace scope. A pass is
not a chat run, so it is never a training trajectory (ENG-17); the note it posts in the home conversation
carries counts only. Logs carry ids, counts and error classes, never content.

**Team agents (SUP-6).** Code in `named-agents/team/`; migration `20261121200000_team_agents`. The publish
target is `named_agents.organizationId` (a NON-personal org). `named_agent_teams` (one row per agent ever
published) holds `defaultRole` (`none` | `collaborator`), `appIdentities` (JSON: connector group → `owner` |
`bot`; absent = the requester's own), `publishedAt` / `publishedById`, `firstPublishedAt` (never moves) and
the last unpublish's `unpublishReason` (`owner`, `org_admin`, `owner_left`, `archived`) and
`lastOrganizationId`. `named_agent_members` holds the grants (`manager` | `collaborator`, unique per agent and
user). `named_agent_learnings` holds the learnings (`proposed`, `approved`, `rejected`, `superseded`, with
`proposedById`, `reviewedById`, `reviewedAt` and the proposing chat). **Access** (`team-access.ts`
`resolveTeamAccess`) is evaluated on every request and every run, never cached: the agent live and
published, its org a team org and not `suspended` (a suspended org holds its agents for everyone but the
owner without unpublishing them, and `publishAgent` refuses it with 409), its owner still an active member
(else the publish is void at once and `autoUnpublishOwnerLeft` writes the unpublish; the org-members DELETE
route and every SCIM deprovision — PUT / PATCH `active:false` and DELETE, through `setActive` — also call
`onOrgMembershipChanged`), the viewer an active adult and an active member (org-access `resolveMembership`:
a deprovisioned membership is absent), then a grant, the default, or org-access `agents:manage` (OWNER,
ADMIN: see + unpublish, no role). Any error is no access. `named-agents.service.ts` `accessRow` maps no
access to 404 and a missing capability (`team-limits.ts` `teamRoleCan`) to 403; delete, memory, channels,
meetings, proactive work and the activity feed stay owner-only. Manager edits are bounded in the service:
tool groups must be a subset of the current ones, every existing rule must stay as strict or stricter, and
`readsUserMemory` is refused. **Member threads** are chats the member owns carrying `namedAgentId`
(created on the first hand-off or `POST /thread`, never ghost, titled `homeChatTitle` like the home
conversation). **Renames**: an edit of `name` or `emoji` calls `named-agent-ops.ts` `retitleAgentChats` for the
owner and every member with a thread whom `resolveTeamAccess` still admits (none while unpublished). A chat
has no "titled by hand" marker (`titlePinned` is set both when Digby titles an agent chat and on any manual
rename), so only chats whose title is still exactly the old derived title are retitled; the guard is in the
write's own WHERE. `loadNamedAgentForRun` falls through to
`team-runtime.ts` `loadTeamMemberRun` when the chat is not one of the runner's own agents: the
responsibilities, tool groups, admin model and rules apply; memory is the approved learnings only
(`approvedLearningLines`, neutralised and framed as facts); `readsUserMemory` is false; there is no agent
hand-off tool; and the run carries `team.identity`, a `TeamIdentityPolicy`. `chat-agent.service.ts` passes it
as `teamIdentity` and stamps the turn's `billUserId` with the member. `coding/agent.ts` enforces it twice:
`narrowToolSchemasForTeamIdentity` over the schema list, and `routeTeamIdentityCall` in `executeTool`
(`team-identity.ts`). Owner mode runs a read through `executeIntegrationTool(ownerId, …)` and stages every
write with `registerPendingConfirmation` for the owner on the agent's home chat (`triggeredBy` "Team agent
…"; a member's `confirmationId` re-call is refused). The owner's Confirm executes it through the existing
confirmations route. Bot mode allows only `slack_post_message`, only into the agent's Slack bindings, after
`evaluateActionRules` for the requester; `ask` stages a `team_agent.bot_post` card for the requester, which
`confirmations.controller.ts` posts through `postTeamBotMessage` after re-checking access. In a member's
thread `remember_fact` calls `proposeLearning`, `forget_fact` is refused, and `list_memory` shows the approved
learnings (`named-agent-memory.ts`). **Analytics** (`team-analytics.ts`) reads `loop_metrics` `run_spend` /
`run_tokens_*` over the agent's chats (attributed to `meta.billUserId`, else the chat owner), the
`agent.handoff` activities, the `pending_confirmations` in those chats, SUP-5 findings and the learnings.
Collaborators get `scope: self`, cut to their own rows. **ENG-17**: `trajectory-loader.ts` `isTeamAgentRun`
excludes (`team_agent`) every run in a chat of an agent from its `firstPublishedAt` on, failing closed.

## API

All routes are under `/api/digby` and need a signed-in adult account. They are owner-only unless the
agent is a team agent, in which case each route admits the roles listed in [Roles](#roles). An agent you
can't use answers `404`, exactly like one that does not exist; one you can see but whose action your role
does not allow answers `403`. Child accounts get `403` on every route.

| Method | Path | Description |
|---|---|---|
| GET | `/named-agents` | Your agents, with status, schedules and what is waiting on you |
| GET | `/named-agents/meta` | Form data: limits, tool groups, colours, rule categories; models for admins |
| GET | `/named-agents/activity?agentId=&before=&limit=` | The activity feed (cursor-paginated, up to 100 a page) |
| POST | `/named-agents` | Create an agent and its conversation (400 at 10) |
| GET | `/named-agents/:id` | One agent: responsibilities, rules, schedules |
| PATCH | `/named-agents/:id` | Edit (model is admin-only; rules may only tighten) |
| DELETE | `/named-agents/:id` | Delete: archive, keeping history and memory |
| POST | `/named-agents/:id/handoff` | Hand off a task (`{ task }`; 409 while paused or stopped) |
| POST | `/named-agents/:id/pause` | Pause |
| POST | `/named-agents/:id/resume` | Resume |
| POST | `/named-agents/:id/stop` | Stop |
| POST | `/named-agents/:id/schedules` | Add a schedule (`{ prompt, kind, intervalMinutes }`) |
| PATCH | `/named-agents/:id/schedules/:scheduleId` | Pause or resume one schedule (`{ enabled }`) |
| DELETE | `/named-agents/:id/schedules/:scheduleId` | Remove a schedule |
| GET | `/named-agents/:id/memories` | What the agent remembers |
| POST | `/named-agents/:id/memories` | Add a fact (`{ key, value }`) |
| DELETE | `/named-agents/:id/memories/:memoryId` | Delete a fact |
| POST | `/named-agents/:id/memories/:memoryId/share` | Copy a fact into your own memory |
| PATCH | `/named-agents/:id/memories/:memoryId` | Mark a fact shareable in channels (`{ channelShareable }`) |
| GET | `/named-agents/:id/channels` | Its channel bindings, which providers are set up, and the limits |
| POST | `/named-agents/:id/channels` | Add it to a channel (400 unconfigured provider or bad ids; 409 already watched) |
| PATCH | `/named-agents/:id/channels/:bindingId` | Change mode, offers, who can ask, the access switches |
| DELETE | `/named-agents/:id/channels/:bindingId` | Remove it from a channel |
| GET | `/named-agents/:id/proactive` | Its proactive setting, the sources it can read now, the next and the last pass, finding counts |
| PUT | `/named-agents/:id/proactive` | `{ enabled?, sources?, cadenceHours?, morningPass?, weekdaysOnly?, workStartHour?, workEndHour?, quietStartHour?, quietEndHour? }` (400 a source that is not connected, or no connected source when turning on) |
| POST | `/named-agents/:id/proactive/run` | Run a pass now, in the background (202; 409 while paused, stopped, off or already running) |
| GET | `/named-agents/:id/findings?status=&before=&limit=` | Its findings by status (`open`, `done`, `dismissed`, `snoozed`, `all`), newest first, cursor-paginated |
| PATCH | `/named-agents/:id/findings/:findingId` | Mark done, dismiss, snooze or reopen (`{ status, snoozeHours? }`) |
| POST | `/named-agents/:id/thread` | Open my conversation with it: the owner's home conversation, or a teammate's own thread (`{ chatId }`) |
| GET | `/named-agents/:id/team` | Where it is published, the people and roles, the team-wide default, each app's identity (owner and managers) |
| POST | `/named-agents/:id/publish` | Publish to a team you belong to (`{ organizationId }`; owner only; 400 a personal workspace, 404 a team you are not in, 409 a ghost home conversation) |
| POST | `/named-agents/:id/unpublish` | Unpublish (the owner, or an admin of the team) |
| PATCH | `/named-agents/:id/team` | `{ defaultRole?, identities?, acknowledgeOwnerAccounts? }` (only the owner turns on `owner`, and only with the acknowledgement) |
| POST | `/named-agents/:id/team/members` | Give a team member a role (`{ identifier, role, acknowledgeManager? }`; managers only by the owner) |
| PATCH | `/named-agents/:id/team/members/:userId` | Change someone's role (`{ role, acknowledgeManager? }`) |
| DELETE | `/named-agents/:id/team/members/:userId` | Remove someone's role |
| GET | `/named-agents/:id/learnings?status=&limit=` | The learnings: every status for reviewers; the approved ones and your own for collaborators |
| POST | `/named-agents/:id/learnings` | Add a learning, approved at once (`{ key, value }`; owner and managers) |
| PATCH | `/named-agents/:id/learnings/:learningId` | Approve, optionally edited, or reject (`{ action, key?, value? }`) |
| DELETE | `/named-agents/:id/learnings/:learningId` | Remove a learning |
| GET | `/named-agents/:id/analytics?days=7\|30` | Usage counts: the team's for the owner and managers, your own for collaborators |
| GET | `/named-agents/:id/phone` | Its phone number, phone settings and recent calls and texts (see [Telephony](TELEPHONY.md#api)) |
| PUT | `/named-agents/:id/phone` | `{ allowedCallers?, allowedTexters?, greeting?, voicemailEnabled?, unknownSenderPolicy?, allowConnectors?, allowOwnerMemory? }` |

`GET /named-agents` also returns `teamAgents` (the team agents you can see, each with a `team` block: your
role, the team, the owner's name and your capabilities) and `teamNotices` (agents unpublished because their
owner left, for their managers). A published agent you own carries the same `team` block.

The provider webhooks (no session, verified by the provider) are `POST /api/digby/inbound/slack/events`
(AGT-2's, shared), `POST /api/digby/inbound/slack/interactivity` (offer buttons, the same signing
secret) and `POST /api/digby/inbound/teams/messages` (Bot Framework JWT).
