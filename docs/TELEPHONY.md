# Phone calls and texts

Digby can have a phone number. An [agent](AGENTS.md) with a number answers calls and text messages for
you, and your own Digby can have one too. When you ask, Digby can also call or text someone for you, but
only after you approve it.

- [What it does](#what-it-does)
- [Your phone (Account → Phone)](#your-phone-account--phone)
- [An agent's phone](#an-agents-phone)
- [Text messages](#text-messages)
- [Calls](#calls)
- [Calling and texting someone for you](#calling-and-texting-someone-for-you)
- [Consent and the CRTC rules](#consent-and-the-crtc-rules)
- [Costs and limits](#costs-and-limits)
- [Privacy](#privacy)
- [For administrators](#for-administrators)
- [How it works](#how-it-works)
- [What was verified, and what was not](#what-was-verified-and-what-was-not)
- [API](#api)

Phone calls and texts are **off** until an administrator sets up a provider (Twilio or Telnyx, both of which
sell Canadian numbers) and assigns numbers. Until then, Account → Phone says so. An **air-gapped** Digby
(`DIGBY_AIRGAP=1`) has no phone at all: a phone network is outside any air gap, so the feature is refused
and hidden. Digby Kids accounts can't use phone calls or texts.

## What it does

| Who calls or texts the number | What happens |
|---|---|
| **You**, from your verified phone | A text is a normal hand-off to the agent. A call is a short conversation with it. |
| **Someone you allowed** (the line's allowed callers and texters) | They talk to the agent in a safe, narrow mode: web search, no access to your memory or connected apps unless you widen it, and nothing that acts on your behalf. |
| **Anyone else** | Nothing runs. You choose whether their text is ignored or shows up in your inbox as "a text from an unknown number". A call can leave a voicemail if you allow it. |

Every call starts the same way: the caller hears that they are talking to **an AI assistant** and that **the
call is transcribed**. Digby never pretends to be a person.

## Your phone (Account → Phone)

**Verify your number.** Enter your mobile number and select **Send code**. Digby texts you a 6-digit code;
enter it to confirm. Once verified, texts and calls from that number count as you on every Digby number you
own (an agent's, or your own line).

- A code lasts 10 minutes. After 5 wrong tries, ask for a new one. At most 5 codes an hour.
- A number can be verified on one account only.
- **Caller ID can be spoofed.** Your verified number tells Digby who is probably calling, never that you
  approved something. Anything consequential you ask for by text or on a call still waits for your
  confirmation in Digby (see [Text messages](#text-messages)).

**Your Digby number.** If an admin gave your own Digby a number, it shows here with the same settings as an
agent's phone (allowed callers and texters, the greeting, voicemail, unknown senders), plus this month's
usage against your caps and your recent calls and texts.

## An agent's phone

Open **Agents**, pick an agent, then its **Phone** tab.

| Setting | Default | What it does |
|---|---|---|
| Number | Assigned by an admin | The agent's number. One number per agent. |
| Allowed callers | None | Numbers that get a conversation with the agent on a call. |
| Allowed texters | None | Numbers whose texts the agent answers. |
| Greeting | "How can I help?" | What it says after the disclosure, up to 300 characters. |
| Voicemail | On | When the agent can't take a call live (the speech service is down, or the caller is unknown and you chose the inbox), the caller can leave a message. Digby transcribes it into your inbox. |
| Unknown senders | Ignore | **Ignore**, or **Put it in my inbox**: an inbox card with the words, and voicemail for unknown callers. |
| Let allowed people use my connected apps | Off | Widens an allowed person's text conversation to your Gmail, Drive, Microsoft 365 and the rest. |
| Let allowed people use my memory | Off | Also needs the agent's own **Let it use my memory** setting. |

The tab also lists recent calls and texts as transcript cards.

## Text messages

**From you (your verified phone).** The text is handed to the agent's conversation, exactly as if you had
handed off a task, and the agent answers by text. It runs as an **unattended run**: the text is treated as
untrusted (it could be spoofed) and can't approve anything, so anything consequential (emailing someone,
paying, deleting, calling or texting someone else) becomes a card you confirm in Digby. On your own line, your
texts go to a **Phone** chat for that line.

**From an allowed texter.** Each person gets their own conversation, in your chat list, carrying the agent.
Every run in it is **phone-safe**, whoever starts it (even you, typing into it):

- tools: web search only, plus your connected apps if you switched that on;
- memory: only the agent's facts you marked shareable (the same switch as for channels); your own memory only
  if you allowed it;
- the agent is told plainly that the person is not you, must never reveal your private information, and
  must offer to pass requests to you instead of acting on them;
- no calls or texts to anyone else.

**From anyone else.** Ignored, or (if you chose the inbox) one card in your inbox quoting the text. At most 10
such cards an hour per number. An unknown sender never starts a run and never reaches a tool.

**Replies** are sent from the agent's number to the person who texted. They are plain text, cut at 480
characters (about three SMS). If the agent decides there is nothing to say, nothing is sent. Your
[approval rules](APPROVALS.md) apply: with **Text messages → Ask** a reply waits for you as a card; with
**Hand off** you get the text to send yourself.

**STOP, START and HELP.** A text that is just `STOP` (or `STOPALL`, `UNSUBSCRIBE`, `CANCEL`, `END`, `QUIT`,
`ARRÊT`) records an **opt-out** for that number: Digby sends it nothing more, from any of its numbers, until
it texts `START` (or `UNSTOP`, `YES`). `HELP` (or `INFO`, `AIDE`) gets a short description of the line.
Twilio and Telnyx answer these keywords themselves; Digby only replies when they did not.

Limits: 20 texts per sender per number every 10 minutes. Text in other languages and emoji are fine; longer
texts are split into segments by the carrier.

## Calls

**Live conversation.** When you or an allowed caller calls, the agent answers:

1. It says who it is, that it is **an AI assistant**, and that **the call is transcribed**. Then the greeting.
2. You talk. When you pause, it transcribes what you said on the instance's speech-to-text seat (the
   self-hosted speech service first), thinks for a moment and answers in a sentence or three, spoken on the
   text-to-speech seat.
3. **Interrupt it any time**: when you start talking, it stops and listens.

A call is meant to be quick. **By default it has no tools**: it can't send, book, buy, change or look up anything in
your accounts. When you (or an allowed caller) ask for something like that, it says it will pass it on, and
you get **a card in your inbox** naming the request. Answer the card in Digby to have the agent do it, under
your approval rules. This holds even when the call comes from your own verified phone, because caller ID can
be spoofed.

To opt in to bounded read-only calendar and notes lookups (`calendar_list_events`, `calendar_free_busy`,
`list_notes`, 2.5 s timeout cap) on inbound calls whose caller ID matches your registered phone, **both** an
instance admin and the line owner must explicitly enable it:

1. An admin enables `ownerVoiceTools: "calendar_notes"` via `PUT /api/digby/telephony/admin/settings` (stored
   in the database, so it works across Docker Compose, air-gap, Helm, and Digby Lite without extra environment
   variables).
2. The line owner enables **Your connected apps** (`allowConnectors: true`) on that specific line
   (`PUT /api/digby/telephony/me/line` or `PUT /api/digby/named-agents/:id/phone`), keeping other users' lines
   tool-less on multi-user instances.

Even when both are enabled, mailbox reads (Gmail), personal memory reads, and all write actions remain strictly
blocked on the phone channel — write requests are saved to your Digby inbox (capped at 3 per call) for your
explicit approval in the app.

On a call from you, the agent may use its own memory. On a call from an allowed caller, only the facts you
marked shareable. Your own memory is never read on a call.

**Limits.** A call lasts at most 10 minutes (or less when your month's minutes are nearly used) and 20
exchanges. Then the agent says goodbye and hangs up. Callers can call at most 5 times every 10 minutes.

**Voicemail.** When the live agent isn't available (the speech service is down, calls are not set up, or the
caller is unknown and you chose the inbox), the caller hears the disclosure and a prompt, in the provider's
own voice, and can leave a message of up to 2 minutes. Digby transcribes it into your inbox and deletes the
recording at the provider. If it can't transcribe it for several hours, it tells you and leaves the recording
in your provider account.

**Declined.** An unknown caller, when you chose "Ignore", hears the disclosure and that the line only takes
calls from people added to it. So does every caller once the line has used its month's minutes.

**Transcripts.** When a call ends, its transcript appears as a card in the conversation it belongs to (the
agent's conversation for your calls, the caller's own conversation for allowed callers) and in the agent's
activity. The caller's words are marked as theirs, never as instructions.

## Calling and texting someone for you

Ask Digby, in a chat or an agent's conversation, to text or call someone. It uses the agent's number (or your
own line). Two approval categories govern it, both starting on **Ask**:

| Category | Covers |
|---|---|
| **Text messages** (`sms_send`) | Texts Digby sends, and replies to people who text your numbers. |
| **Phone calls** (`phone_call`) | Calls Digby places: it says who it is, that it is an AI calling on your behalf and that the call is transcribed, then the message you approved, and it can take a short reply. |

- Every text or call shows you a **card** first: who, from which number, and exactly what it will say.
  Nothing is dialled or sent until you confirm.
- **A first contact is never automatic.** Even with an **Allow** rule, a text or call to a number you have
  never successfully texted or called asks.
- **Scheduled and automatic runs** can only prepare the card; you confirm it.
- **One recipient each.** Digby never sends to several numbers at once.
- **Always refused**, whatever a rule says: emergency numbers (911 and every way of dialling it, 112, 999),
  N11 service numbers (211, 311, 411, 511, 611, 711, 811), premium and toll numbers (1-900, 1-976), short codes,
  Digby's own numbers, and numbers that texted STOP.
- **Canada and the US (+1) only**, unless an admin allows other country codes.
- **Quiet hours.** Calls and texts only go out between **9:00 and 21:30 on weekdays** and **10:00 and 18:00 on
  weekends**, in the recipient's time. Digby knows it for Canadian area codes (when an area code spans
  several time zones, every one of them must be inside the hours); for others it uses your time zone. A card
  confirmed outside the hours is refused, and Digby says when the window opens.
- Every check runs again when you confirm a card, so a card confirmed after the person texted STOP, or at
  night, does nothing.

A call's transcript lands in the conversation that placed it.

## Consent and the CRTC rules

Digby is a personal assistant, not a telemarketing tool, and it is built to stay well inside the
**CRTC Unsolicited Telecommunications Rules** and **CASL**:

- every call discloses that it is an AI and that it is transcribed, and says on whose behalf it calls;
- calls and texts keep the telemarketing hours (9:00–21:30 weekdays, 10:00–18:00 weekends) in the recipient's
  time;
- one recipient per action, each one approved by you; no bulk sending and no automatic first contact;
- STOP is honoured at once and for every number, and HELP explains the line;
- an agent's number answers only the people you allowed.

**Your responsibilities.** You must have a reason to contact the people you ask Digby to call or text, and
consent where the law requires it (CASL applies to commercial electronic messages, which include texts).
Don't use Digby for sales calls or marketing campaigns: the National Do Not Call List rules apply to
telemarketing, whoever places the call. Tell people who are allowed to call or text your agent that they are talking to an AI.
Recording and transcription laws vary: the disclosure covers the AI-and-transcribed notice, and Digby keeps no
audio.

## Costs and limits

The provider bills the account the admin set up. Digby keeps an **estimate** on every call and text record:

| | Twilio (default estimate) | Telnyx (default estimate) |
|---|---|---|
| A minute of a call, in or out (rounded up) | US$0.014 | US$0.007 |
| A text segment sent | US$0.0083 | US$0.0045 |

These are list prices for Canadian local numbers as published by each provider in 2026. Your own prices
vary (volume, carrier fees, numbers' monthly rent); an admin can set the per-minute and per-text estimates in
Admin → Phone.

**Monthly caps** (Admin → Phone), per person and per organisation:

| Cap | Default | Counts |
|---|---|---|
| Minutes per person | 300 | Every call on that person's lines, in and out |
| Texts per person | 500 | Every text sent from that person's lines (replies, outbound, verification codes) |
| Minutes / texts per organisation | none | The same, for everyone whose default organisation it is |

At a cap, outbound calls and texts are refused, replies are not sent (the conversation says so), incoming
calls are declined with a short message, and a live call is cut short. STOP / START / HELP replies are always
sent. Calls and texts also respect the account's usage limit (the lifetime spend cap), when there is one.

## Privacy

- **No audio is stored.** Live call audio is processed in memory; voicemail recordings are fetched,
  transcribed and deleted at the provider.
- **Transcripts and text bodies** are kept for 90 days by default (`TELEPHONY_TRANSCRIPT_RETENTION_DAYS`,
  `0` keeps them), then cleared. The call and text records (time, direction, status, duration, cost) stay.
- **Logs** never contain a message, a transcript or audio, and phone numbers in logs are masked (`+1••••••••23`).
- **The admin log** shows metadata only: masked numbers, statuses, durations, segments and costs.
- Verification codes are stored only as a hash; the text log records "(verification code)".
- Phone conversations are never ghost chats.
- Under the sovereign profile (`MODEL_PROFILE=sovereign`), call audio only goes to self-hosted speech seats;
  with no self-hosted speech service, calls go to voicemail.

## For administrators

### What you need

- A Twilio or Telnyx account with one or more **Canadian numbers** already bought (or ported) there. Digby
  never buys numbers.
- A **public HTTPS address** for your Digby. Texts work with any address the provider can reach; calls need
  HTTPS, because the call audio is a `wss://` WebSocket.
- For live calls, a speech-to-text and a text-to-speech seat (see [Voice](VOICE.md)). Without them, calls go
  to voicemail.

### Twilio

1. In the Twilio Console, note the **Account SID** and **Auth Token** (Account → API keys & tokens). The auth
   token also signs Twilio's webhooks.
2. For each number (Phone Numbers → Manage → Active numbers):
   - **Messaging → A message comes in**: Webhook, `POST`,
     `https://digby.example.com/api/digby/telephony/webhooks/twilio/sms`
   - **Voice → A call comes in**: Webhook, `POST`,
     `https://digby.example.com/api/digby/telephony/webhooks/twilio/voice`
   - **Voice → Call status changes**: `https://digby.example.com/api/digby/telephony/webhooks/twilio/status`
3. Set `TELEPHONY_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`.

Twilio's default opt-out handling (STOP / START / HELP) stays on; Digby records the opt-out too.

### Telnyx

1. In the Mission Control Portal, create an **API key** and copy the **public key** (Keys & Credentials →
   Public Key).
2. Create a **Call Control application** with the webhook URL
   `https://digby.example.com/api/digby/telephony/webhooks/telnyx` (API v2), and note its id.
3. Create (or edit) a **Messaging profile** with the same webhook URL.
4. Assign your numbers to the application and the profile.
5. Set `TELEPHONY_PROVIDER=telnyx`, `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `TELNYX_CONNECTION_ID` (the Call
   Control application) and, optionally, `TELNYX_MESSAGING_PROFILE_ID`.

### Environment

| Variable | Default | What it does |
|---|---|---|
| `TELEPHONY_PROVIDER` | unset | `twilio` or `telnyx`. Unset = off (this is the switch; there is no separate kill switch). |
| `TELEPHONY_PUBLIC_URL` | `SELFHOST_PUBLIC_URL` | The public `https://` origin the provider calls. |
| `TELEPHONY_TRANSCRIPT_RETENTION_DAYS` | `90` | Days transcripts and text bodies are kept. `0` keeps them. |
| `TWILIO_ACCOUNT_SID` | | Twilio account (`AC…`). |
| `TWILIO_AUTH_TOKEN` | | Twilio auth token (secret). |
| `TELNYX_API_KEY` | | Telnyx API key (secret). |
| `TELNYX_PUBLIC_KEY` | | Telnyx webhook public key (base64, 32 bytes). |
| `TELNYX_CONNECTION_ID` | | Telnyx Call Control application id (needed for calls). |
| `TELNYX_MESSAGING_PROFILE_ID` | | Telnyx messaging profile (optional). |

Credentials come only from the environment or a **mounted secret file**: set `TWILIO_AUTH_TOKEN_FILE` (or
`TELNYX_API_KEY_FILE`, or any of the names above with `_FILE`) to a file holding the value. They are never
stored in the database or shown in any page; Admin → Phone shows only whether they are set.

Self-hosting passes these to the backend and the worker through `docker-compose.selfhost.yml`.

On **Kubernetes**, the Helm chart (1.4.0) has a `telephony` block in `charts/digby/values.yaml`. The secrets
come from Secret keys, never plain values:

```yaml
telephony:
  provider: twilio
  publicUrl: https://digby.example.com
  twilio:
    accountSid: AC…
    authTokenRef: { name: digby-telephony, key: twilio-auth-token }
```

```bash
kubectl create secret generic digby-telephony --from-literal=twilio-auth-token='<the auth token>'
```

The chart sets them on the backend and the worker, and only the ones you fill in. The chart's default-deny
egress NetworkPolicy also blocks `api.twilio.com` / `api.telnyx.com`: allow that egress, and expose the
webhook and media paths publicly over HTTPS.

**Behind the self-host Caddy entrypoint** nothing extra is needed: the webhooks and the media WebSocket are
under `/api/`, which Caddy already sends to the backend, and Caddy proxies WebSocket upgrades as is. Behind
another proxy, make sure it forwards WebSocket upgrades on `/api/digby/telephony/media/` and keeps
long-lived connections open (a call lasts up to 10 minutes).

### Admin → Phone

- **Provider**: whether it is set up, which provider, what is missing (names only), and the webhook URLs to
  paste into the provider's console.
- **Numbers**: add a number by E.164 (`+15145550100`). Digby checks it exists in your provider account.
  Assign it to an agent (by the agent) or to a person's own Digby (by their email), unassign it, or remove it
  (it stays in your provider account). One number per agent and one per person. A Digby Kids account can't
  be given a number.
- **Limits**: the monthly caps, the countries beyond +1 that outbound may reach (by calling code, such as
  `44`), and the cost estimates.
- **Log**: calls and texts, metadata only.

### Adding a SIP trunk later

Everything carrier-specific is behind one interface (`backend/src/modules/digby/telephony/providers/types.ts`):
verify and parse webhooks, answer a call, send a text, place / end / redirect a call, look a number up, fetch
and delete a recording, and the media-stream framing. A SIP-trunk adapter implements the same interface: its
webhooks come from the SIP gateway (or a small sidecar bridging SIP/RTP to the same WebSocket framing: the
voice pipeline only needs 8 kHz μ-law frames in and out, plus clear and mark), `sendSms` refuses (most trunks
carry no SMS) and `lookupNumber` reads the trunk's DID list. Register it in `providers/index.ts` and add its id
to `TELEPHONY_PROVIDER_IDS`; nothing else changes.

### Troubleshooting

- **Webhooks answer 503.** `TELEPHONY_PROVIDER` or its credentials are not set on the process that received
  the request.
- **Webhooks answer 403.** The signature didn't verify: the URL in the provider console must match
  `TELEPHONY_PUBLIC_URL` + the path exactly (scheme and host included), or the auth token / public key is
  wrong. For Telnyx, the server clock must be within 5 minutes.
- **Webhooks answer 404.** The number isn't added in Admin → Phone (or Digby is air-gapped).
- **Calls always go to voicemail.** No public `https://` URL, no speech seats, or (sovereign) no self-hosted
  speech service.
- **A text was never answered.** The sender isn't the verified owner or an allowed texter, texted STOP, hit the
  per-sender limit, or the reply is waiting as a card (Text messages → Ask).

## How it works

This section is for operators and developers. The code is in `backend/src/modules/digby/telephony/`.

**Webhooks** (`telephony-webhooks.ts`) are public by session and gated by signature. The raw body is read
before `express.json` (256 KB max). Twilio: `X-Twilio-Signature` is HMAC-SHA1 over the full URL plus the
POST parameters sorted by name, keyed with the auth token, base64, compared in constant time. Telnyx:
`telnyx-signature-ed25519` is an Ed25519 signature over `timestamp|raw body`, checked with the public key,
with the timestamp within 5 minutes. A verified signature is claimed once in Redis (a replay is `409`), the
provider's message or call id is inserted once (a retry is a no-op), a per-IP limiter sits in front
(`rl:telephony:`), and a number that isn't ours is `404`.

**Texts** (`sms-inbound.ts`, `sms-reply.ts`) use the AGT-2 untrusted frame (`neutraliseInboundText`) with a
`[PHONE ref=…]` marker; the run is queued with origin `webhook` (a machine run that can confirm nothing), and
the chat-agent finalize sends the answer back after the opt-out, cap and SUP-1 checks. Requester chats run
phone-safe (`telephony-safety.ts`), narrowing the agent through the same seam as SUP-3 channels and SUP-4
meetings.

**Calls** (`voice-calls.ts`, `media-server.ts`, `voice-session.ts`): the voice webhook answers with a media
stream (Twilio `<Connect><Stream>`, Telnyx Call Control `answer` with bidirectional PCMU streaming) carrying a
short-lived HMAC call token; the media WebSocket (`/api/digby/telephony/media/{twilio,telnyx}`)
bridges nothing until a valid token arrives, and each token works once. The session runs voice-activity and
turn detection on 8 kHz μ-law, speech-to-text on the ASR seat (16 kHz WAV), one short utility-seat turn
(`voice-agent.ts`, tool-less by default; opt-in bounded calendar/notes lookups via `voice-tools.ts` when
`TELEPHONY_OWNER_VOICE_TOOLS=calendar_notes`), text-to-speech on the TTS seat (WAV, transcoded to 8 kHz μ-law), paced playback
with marks, and `clear` for barge-in. Latency budgets are constants (`telephony-limits.ts`:
end-of-speech 700 ms, speech-to-text 1.2 s, model 2 s, first audio 1 s, 4.5 s in total — and 5 s / 7.5 s with
an 18.5 s hard turn cap when opt-in owner lookup turns run) and every turn logs
its numbers (no words); a stage over budget logs a warning.

**Outbound** (`outbound.ts`, `telephony-tools.ts`): the `send_sms` and `place_phone_call` tools are offered to
runs whose owner has a line, never in phone requester or channel threads. Hard checks first, then SUP-1 with
the built-in decision Ask; a card staged by any run executes on the owner's click
(`confirmations.controller.ts`), after the hard checks run again.

**Storage** (migration `20261121220000_telephony`): `telephony_numbers`, `telephony_line_settings`,
`telephony_verified_phones`, `telephony_phone_verifications`, `telephony_opt_outs`, `telephony_calls`,
`telephony_transcript_lines`, `telephony_messages`, `telephony_threads`, `telephony_settings`. The worker's
`telephony` job (every 5 minutes) retries voicemail transcription and runs the retention sweep hourly.

## What was verified, and what was not

**No live Twilio or Telnyx account was used.** The adapters follow the vendors' published documentation:

- Twilio: webhook security (the signature algorithm and its documented test vector, which a test checks),
  Media Streams WebSocket messages (`connected`, `start`, `media`, `mark`, `dtmf`, `stop`; `media`, `mark`,
  `clear` back; `audio/x-mulaw` 8000 Hz), the `<Stream>` noun (`<Connect><Stream>` is bidirectional, its URL
  takes no query string, custom values ride `<Parameter>`), and Advanced Opt-Out (`OptOutType`, error 21610).
- Telnyx: receiving webhooks (Ed25519 over `timestamp|payload`, 5-minute tolerance, the `message.received`
  shape), media streaming (the WebSocket messages, `stream_bidirectional_mode: rtp`, PCMU, `clear`, `mark`),
  the Call Control dial, answer, speak and recording commands, and messaging opt-out behaviour.

Tested with signatures made at test time, recorded webhook shapes, a recording HTTP layer for every REST call,
and synthetic μ-law audio through the whole voice pipeline. **Not exercised live**: real deliveries and
retries, real call audio and its latency, the providers' own voices, number ownership lookups, recording
downloads, Canadian carrier filtering of long-code texts (10DLC-style registration does not apply in Canada,
but carriers filter), and Telnyx's `autoresponse_type` field (handled when present).

## API

All routes are under `/api/digby` and need a signed-in adult account (child accounts get `403`).
Owner routes answer `404` for another account's agent or call. In air-gap mode every route but
`GET /telephony/me` answers `404`.

| Method | Path | Description |
|---|---|---|
| GET | `/telephony/me` | Availability (`state`: off, airgap, misconfigured, ready), your verified phone, your own line, this month's usage |
| POST | `/telephony/me/phone/verify` | Text a code to `{ phone }` |
| POST | `/telephony/me/phone/confirm` | Confirm with `{ code }` |
| DELETE | `/telephony/me/phone` | Remove your verified phone |
| PUT | `/telephony/me/line` | Your own line's settings |
| GET | `/telephony/me/activity` | Calls and texts on your own line |
| GET | `/telephony/calls/:callId` | One of your calls with its transcript |
| GET | `/named-agents/:id/phone` | An agent's number, phone settings and recent calls and texts |
| PUT | `/named-agents/:id/phone` | `{ allowedCallers?, allowedTexters?, greeting?, voicemailEnabled?, unknownSenderPolicy?, allowConnectors?, allowOwnerMemory? }` |
| GET | `/telephony/admin` | Admins: provider status, webhook URLs, numbers, caps |
| PUT | `/telephony/admin/settings` | Admins: `{ userMonthlyMinutes?, userMonthlySms?, orgMonthlyMinutes?, orgMonthlySms?, countryAllowlist?, pricePerMinuteMicros?, pricePerSmsMicros? }` |
| POST | `/telephony/admin/numbers` | Admins: `{ e164, label? }` (422 when it is not in the provider account) |
| PATCH | `/telephony/admin/numbers/:numberId` | Admins: `{ label?, assign? }` (`assign`: `null`, `{ kind: 'agent', agentId }` or `{ kind: 'user', email }`) |
| DELETE | `/telephony/admin/numbers/:numberId` | Admins: unregister a number |
| GET | `/telephony/admin/log?kind=calls\|texts` | Admins: the log, metadata only |

The provider webhooks (no session, signature-verified) are `POST /telephony/webhooks/twilio/sms`,
`/twilio/voice`, `/twilio/status`, `/twilio/recording`, `/twilio/sms-status` and `/telnyx`. The media
WebSocket is `/telephony/media/twilio` and `/telephony/media/telnyx`.
