# Meetings

An [agent](AGENTS.md) can join a **Google Meet**, **Zoom** or **Microsoft Teams** meeting for you as a
guest, or you can capture a meeting locally on your Mac with **no meeting bot** at all. Either way,
Digby takes notes, tracks action items and decisions, and posts a summary to the conversation when the
meeting ends.

Guest-bot meetings join only when you tell the agent to: you send it a link, or you switch on
auto-join for your calendar. Local audio capture runs only when you start recording from the Digby Mac
app.

Open **Agents**, pick an agent, then open its **Meetings** tab.

Digby Kids accounts can't use meetings.

## Local audio capture (bot-free)

On macOS with the Digby desktop app, you can record a meeting directly from your chat's side panel
(**Record locally (no bot)**) without sending a guest bot into the call and without running the hosted
browser service:

- System audio and your microphone are transcribed locally on your Mac; only the text transcript lines
  are sent to your Digby instance (`platform: 'local'`, `state: 'in_meeting'`).
- While recording, Digby surfaces private **Commitment Whispers** — open follow-ups from your earlier
  meetings or inbox that match the meeting's participants or title. Only you see them.
- Stop recording from the Mac app, or select **Leave** on the live meeting in the web **Meetings** tab.
  If the Mac app closes or loses connectivity without finishing, the meetings cron automatically ends
  and finalizes any local capture that has been idle for 15 minutes or running past the 4-hour maximum
  duration, so agents and live slots never stay stuck and transcripts follow the same 90-day retention.
- Local capture shares the same per-agent (1) and per-owner (3) live meeting caps and the same
  `MEETINGS_DISABLED=1` kill switch as guest-bot meetings, and never writes to ghost chats.

## Sending an agent to a meeting

Paste the meeting link into **Send to a meeting**. You can add a title. Then select **Join now**.

- It joins as a guest named after you, for example **Digby (notes for Ana)**, with its camera and
  microphone off.
- If the meeting has a lobby or waiting room, it waits up to 10 minutes for someone to let it in.
- While it's in the meeting, the tab shows the meeting live: who said what, the action items and
  decisions so far, and a **Leave** button.

An agent can be in one meeting at a time, and your agents can be in up to three at once. A paused or
stopped agent can't be sent to a meeting.

These links work:

| Platform | Links |
|---|---|
| Google Meet | `meet.google.com/abc-defg-hij` |
| Zoom | `zoom.us/j/…` (any `*.zoom.us` host, with or without `?pwd=`), `zoom.us/wc/join/…`, personal rooms `zoom.us/my/…` |
| Microsoft Teams | `teams.microsoft.com/l/meetup-join/…`, `teams.microsoft.com/meet/…?p=…`, `teams.live.com/meet/…` |

Links wrapped by Outlook Safe Links or a Google redirect are unwrapped first.

## Joining from your calendar

Switch on **Join meetings from my calendar** in the agent's meeting settings. The agent then joins
events on your connected calendars that have a Meet, Zoom or Teams link, shortly before they start.
It reads every connected Google account and Microsoft 365 (see [Microsoft 365](MICROSOFT_365.md)).

| Setting | What it does |
|---|---|
| Join … minute(s) before the start | 0 to 15 minutes. The default is 1. |
| Only events I organise | Skips events someone else organised. |
| Only events with people from outside my organisation | Skips events where every attendee shares your email domain. Rooms and other resources don't count. |
| Keyword | Joins only events whose title or description contains it. |

It never joins a cancelled event, one you declined, or an all-day event. It doesn't join an event that
started more than 10 minutes ago. Each event is joined at most once, even if the meeting ends early and
the event is still on your calendar.

The **From your calendar** section lists the next three days of events with a meeting link and what
the agent will do about each: when it will join, or why it will skip it.

## In the meeting

**It announces itself.** When it joins, it posts in the meeting chat:

> Hi, I'm Digby, taking notes for Ana. Say or type "Digby leave" to remove me.

An admin can turn the announcement off for the whole instance. It's on by default.

**"Digby leave" removes it at once.** Anyone in the meeting can type **Digby leave** in the meeting
chat, or say it so that it shows up in the live captions. The agent leaves straight away. It doesn't
ask you first and doesn't post anything on the way out.

**It answers questions put to it in the meeting chat.** Start a message with its name: **Digby, what
did we decide about pricing?** or **@Digby summarise the last ten minutes**. The agent answers in a few
sentences, from what was said in the meeting. Each answer is a public post, because people outside your
organisation may be in the meeting. Your [approval rules](APPROVALS.md) apply to it as **Posting to
channels and public feeds**, and the content check runs first. An answer that doesn't pass isn't
posted: the meeting gets "I can't answer that here — I've passed it to Ana" and the held answer
appears in the agent's meeting conversation. You can switch answering off.

**It keeps notes as it goes.** Every 40 lines of transcript, it picks out new action items (with the
person who owns each one when someone was named), decisions and open questions. The live view shows
them.

**It leaves on its own** when the meeting ends, when it's removed, when everyone else has left (after
2 minutes alone, or 15 minutes if nobody else ever joined), or after 4 hours.

**You can make it leave.** Select **Leave** in the live view. If you switch on **Post the summary in
the meeting chat first**, it posts a short summary before leaving. That post goes through your approval
rules and the content check too.

## After the meeting

The summary goes to the agent's conversation. It has:

- a TL;DR,
- the decisions,
- the action items, with owners when they were named,
- the open questions,
- who was there.

The full transcript stays on the agent's **Meetings** tab. Select a past meeting to read the summary,
the action items and the whole transcript.

You can also have the summary emailed to you. It's sent from Digby's own address to your account email,
when the instance has Digby email set up.

**Action items stay in the summary.** Digby has no personal task list to put them in. Reply in the
agent's conversation to turn any of them into tasks, for example in Asana. The normal tools and your
approval rules apply there.

If the agent couldn't join, for example because nobody let it in, its conversation says so in one line.

## What it can use in a meeting

People outside your organisation can talk to the agent in a meeting, and anyone in the call can steer
what it reads. So a meeting turn runs on a narrow set of tools:

- **Always:** web search and reading web pages, on top of the agent's responsibilities and its own memory.
- **Never:** browser and computer use, your other chats and projects, images, the code interpreter,
  skills, plugins, sharing and notifications.
- **Only if you allow it:** your connected apps (Gmail, Drive, Slack, Microsoft 365, your MCP servers
  and the rest) with **Your connected apps**, and your memory with **Your memory**. Your memory also
  needs the agent's own **Let it use my memory** setting.

These only narrow what the agent already has. A meeting never gives it a tool it doesn't have.

The meeting conversation is the agent's: its rules, memory, pause and stop apply, and its activity
appears in the agent's activity feed.

## Meeting settings

| Setting | Default |
|---|---|
| Join meetings from my calendar | Off |
| Lead time, Only events I organise, Only events with people from outside my organisation, Keyword | 1 minute, off, off, empty |
| Answer questions put to it in the meeting chat | On |
| Offer to post the summary in the meeting chat when I make it leave | Off |
| Email me the summary | Off |
| Transcribe the meeting audio when captions are unavailable | Off (needs the admin switch) |
| Your connected apps | Off |
| Your memory | Off |

## Captions and audio

**Captions first.** The agent turns on the platform's own live captions and reads them. Captions carry
the speaker's name, so the transcript says who said what, and there's no audio to process. The agent
also reads the meeting's text chat.

**Audio fallback.** If captions can't be turned on, an admin can let the agent transcribe the meeting
audio instead (`MEETINGS_AUDIO_FALLBACK_ENABLED=1`, then the agent's own setting). It records the
meeting's incoming audio in 15-second segments and sends them to the instance's speech-to-text seat,
with speaker separation when that seat supports it (see [Voice](VOICE.md#who-said-what-speaker-labels)).
Speakers then show as **Speaker 1**, **Speaker 2** and so on, numbered per segment, not by name. Without
the fallback, a meeting with no captions is noted from its chat only, and the meeting conversation says
so.

## Platform caveats

- **Lobbies and waiting rooms.** Someone in the meeting has to let the agent in. It waits up to 10
  minutes.
- **Meetings it can't join.** A meeting that only admits signed-in accounts, a Teams tenant that blocks
  anonymous guests, a Zoom meeting that needs a passcode the link doesn't carry, or a meeting limited
  to authenticated users. The agent can't sign in, so it reports that the meeting needs a signed-in
  account.
- **Zoom** opens in Zoom's browser client. The host must allow joining from the browser.
- **Teams** may not offer live captions to guests in some organisations. The agent then notes the
  meeting chat only, or uses the audio fallback if it's on.
- **Platforms change their pages.** The agent finds the controls through a small set of selectors per
  platform. When a platform redesigns its meeting page, joining or captions can stop working until
  those selectors are updated.

## Privacy

- The join link is stored for the agent to open. Logs and lists show a shortened form with passcodes
  and tokens removed.
- Transcript lines are kept for 90 days by default (`MEETINGS_TRANSCRIPT_RETENTION_DAYS`, `0` keeps
  them). The meeting record, its summary and its action items stay.
- Meeting conversations and meeting summaries are never included in the [training data export](TRAINING_TRAJECTORIES.md):
  they contain what other people said.
- Meeting conversations are never ghost chats, and a summary is never posted into a ghost chat.
- Meeting content is not exported to telemetry beyond what the instance's privacy settings allow for
  any chat (see [Observability](OBSERVABILITY.md#privacy-defaults)).

## Sovereign mode

With the sovereign profile (`MODEL_PROFILE=sovereign`):

- Every model turn (answers, notes, the summary) runs on the instance's self-hosted seats, like every
  other turn.
- The audio fallback sends audio only to the self-hosted speech-to-text seat. If the first seat isn't
  self-hosted, nothing is transcribed.
- Captions come from the meeting platform itself. Google, Zoom and Microsoft produce them on their own
  servers, as they do for everyone in the meeting. Digby only reads what the meeting page shows.

## For administrators

**Requirements.** Guest-bot meetings (Google Meet, Zoom, Teams) run in the hosted browser service:

1. Start it: `docker compose -f docker-compose.selfhost.yml --profile browser up -d`.
2. Set `BROWSER_SERVICE_ENABLED=1` and a `BROWSER_SERVICE_SECRET` (`openssl rand -hex 32`) in `.env`.
   The compose file passes the same secret to the backend, the worker and the browser service.

Without them, the Meetings tab says guest-bot meetings aren't available and why. Bot-free **Local audio
capture** from the Digby Mac app does not require the hosted browser service (it is still gated by
`MEETINGS_DISABLED=1`). Digby Lite has no browser service; point `BROWSER_SERVICE_URL` at one you run
elsewhere for guest-bot meetings.

| Variable | Default | What it does |
|---|---|---|
| `MEETINGS_DISABLED` | unset | `1` withdraws meetings: sending an agent answers 503 and auto-join stops. Meetings under way still end cleanly. |
| `MEETINGS_AUDIO_FALLBACK_ENABLED` | unset | `1` lets agents use the audio fallback (each agent still opts in). |
| `MEETINGS_TRANSCRIPT_RETENTION_DAYS` | `90` | Days transcript lines are kept. `0` keeps them. |
| `BROWSER_MEETINGS_MAX` | `4` | Meetings the browser service is in at once. Each holds one browser context for its whole length. |

On Kubernetes, the Helm chart (1.3.0) maps a `meetings` block in `charts/digby/values.yaml` to the first
three: `disabled: true`, `audioFallbackEnabled: true` and `transcriptRetentionDays` (empty for the
default, `0` to keep). It sets them on the backend and the worker, and only the ones you set, so they can
also stay in the backend's env Secret.

**Announcement.** On an agent's Meetings tab, admins see **Announce in the meeting chat on join**. It
applies to every agent on the instance and is on by default.

**Capacity.** Each meeting uses one Chromium context in the browser service, kept for the whole meeting
and never evicted while the meeting runs. Its storage is never written to disk.

## How it works

This section is for operators and developers.

**Joining** (`services/browser/src/meeting/`). A meeting session runs in its own browser context in the
browser service. A generic driver (`session.ts`) runs every platform from a per-platform adapter
(`adapters/meet.ts`, `zoom.ts`, `teams.ts`): CSS selectors and text markers for the pre-join screen,
the lobby, the in-call controls, the captions region, the chat panel and the end screens. Each adapter
has **versioned selector sets**, newest first, each with a fingerprint. The driver uses the first set
whose fingerprint matches the page and reports it. To support a redesigned page, add a set at the top
and keep the old one until the old page is gone. Every selector field is a list, tried in order.

The driver types the guest name, turns the camera and microphone off, joins, and waits in the lobby.
Once admitted, it turns captions on, opens the chat, posts the announcement, and then once a second
reads the captions, the chat and the participant count. A caption merger turns the growing,
re-punctuating caption blocks into finished lines. "Digby leave" is detected in the browser service
itself, so leaving needs no round trip.

The service's endpoints use the same per-session HMAC bearer token as every other browser-service call,
for the session id `meeting:<meeting id>`:

| Endpoint | What it does |
|---|---|
| `POST /v1/meeting/start` | Start a session (idempotent per session id) |
| `POST /v1/meeting/events` | Events after a cursor: state, caption lines, chat messages, participants, audio segments, notices, the end |
| `POST /v1/meeting/chat` | Post in the meeting chat |
| `POST /v1/meeting/leave` | Leave, optionally posting a message first |

`/v1/action` refuses a `meeting:` session id.

**The backend** (`backend/src/modules/digby/meetings/`). A meeting is a `meetings` row with its
transcript in `meeting_transcript_lines` and the agent's settings in `named_agent_meeting_settings`
(not `named_agents.channelBindings`). A **pump** polls the events, applies them in one transaction
guarded on the event cursor, writes transcript checkpoints into the meeting conversation (a chat with
the agent's `namedAgentId`), runs the incremental notes pass, hands addressed questions to the
conversation as a queued, framed message, and writes the summary when the meeting ends. The pump holds
a lease on the meeting row. The process that started the meeting runs it, and the worker's `meetings`
job (every minute) picks up a meeting whose lease lapsed, runs calendar auto-join and the transcript
retention.

The answer to a question comes back through the chat-agent finalize and is posted only after the SUP-1
gate (`meeting_chat_post`, category `public_post`). The meeting-safe tool set is applied where the
SUP-2 runtime loads the agent for a run.

## API

All routes are under `/api/digby`, need a signed-in adult account, and are owner-only: a meeting
or agent you don't own answers `404`. Child accounts get `403` on every route.

| Method | Path | Description |
|---|---|---|
| GET | `/meetings/meta` | Whether meetings are available (and why not), platforms, limits, the announcement setting |
| PUT | `/meetings/admin` | Admins: `{ announceOnJoin }` |
| POST | `/meetings/local/start` | Start a bot-free local audio capture session (`201`): `{ title?, chatId?, agentId?, participants? }` |
| POST | `/meetings/local/:id/lines` | Ingest a bounded batch of locally transcribed lines: `{ lines: [{ speaker?, text, spokenAt? }] }` |
| POST | `/meetings/local/:id/finish` | End a local audio capture session and trigger summary + follow-through finalization |
| GET | `/named-agents/:id/meetings` | The agent's meetings, newest first (`?before=`, `?limit=`) |
| POST | `/named-agents/:id/meetings` | Send the agent to a meeting now: `{ url, title? }` |
| GET | `/named-agents/:id/meetings/upcoming` | Calendar events with a meeting link and what the agent will do about each |
| GET | `/named-agents/:id/meeting-settings` | The agent's meeting settings |
| PUT | `/named-agents/:id/meeting-settings` | Change them |
| GET | `/meetings/:meetingId` | One meeting with its transcript (`?after=<line>` pages it) |
| POST | `/meetings/:meetingId/leave` | Make the agent leave (or end a local capture session): `{ postSummary? }` |

Responses carry the redacted link only.
