# Ghost mode

Ghost mode is a per-conversation privacy switch. When it is on, that one
conversation's models are routed to an endpoint the admin of the instance
designated — a self-hosted model — and the conversation is kept out of
Digby's memory, learning and cross-chat surfacing. When it is off, the
conversation behaves exactly like any other.

The honest one-line version, which is also what the switch and the header
badge say:

> Ghost mode routes this chat through the admin's private endpoint and keeps
> it out of memory and learning. Your transcript stays in your account.

## Who can use it

- **Signed-in users** — on your own plain chats. The **ghost** button (the
  little ghost icon) sits beside the composer, next to **+**:
  - On the home screen, press it **before** you send to start the new chat
    in ghost mode — the chat is created private, so even its first message
    runs on the admin's endpoint and stays out of memory and learning. It
    applies to that one new chat; the next new chat starts normal again.
  - In an open chat, press it to turn ghost mode on or off for that chat.
    The same switch is also in the side panel (**Settings** tab).

  The setting is saved on the chat, so every future turn in that chat runs
  in ghost mode until you turn it off. It is not offered on coding sessions
  or supervisor lanes, or on chats other people shared with you.
- **Guests** — in a guest conversation, the ghost toggle sits beside the
  composer. It applies to that conversation only and is remembered in your
  browser (per conversation), so a reopened guest conversation stays in ghost
  mode.

A quiet **Ghost** badge appears next to the conversation's title in the
header whenever the open conversation is in ghost mode. Hover it for the
one-liner.

The conversation still gets its automatic title: it is generated on the
admin-designated endpoint itself (or derived locally from your first message,
with no network call at all, when no endpoint is designated) — never by a
cloud model that the admin did not designate.

Ghost mode overrides how deeply Digby thinks: a ghost conversation gets
exactly **one** answer from the designated model. It does not run a Double
Checker, an ensemble or a research council, whatever depth the composer,
Auto routing or the decision gate would otherwise pick — a second model would
mean a second inference on a posture whose whole point is one private answer
(and, before 2026-11-03, a "Double Checker is researching alongside…" banner
that promised a comparison the privacy rule never intended to make). Ghost
mode therefore changes **where** the model runs, **how many** models run, and
what is remembered — one model, one answer, nothing remembered.

## What the admin designates

The instance's admin chooses ONE self-hosted model that all ghost
conversations run on (**Account → Admin → Endpoints → Model roles → Ghost
mode**). The admin can see, change or clear the designation at any time; a
change applies to new turns.

If no model is designated (or the admin has switched it off), the ghost
toggle still works: the conversation keeps its ghost privacy — it stays out
of memory, learning and cross-chat surfacing — but the answers run on the
instance's normal lineup, and the answer says so. Nothing about a ghost
conversation ever routes through a model the admin did not designate.

## What it does and does not do

**Does:**

- Routes the conversation's model — exactly one inference, the lead — to the
  admin-designated self-hosted endpoint. No Double Checker, ensemble or
  research council runs on a ghost conversation, whatever depth would
  otherwise apply.
- Keeps the conversation out of Digby's per-user memory, out of learning, and
  out of cross-chat surfacing.
- Turns off the **mic** and **Read aloud** unless the instance's speech
  models are self-hosted (see **Voice in a ghost conversation** below).
- Keeps the [code interpreter](CODE_INTERPRETER.md) working, but deletes its
  workspace (the copies of your files and anything the program left there) at
  the end of every answer. The files the program saved are delivered as usual
  and are deleted together with the conversation.
- Reads the [notes](NOTES.md) you attached to the conversation, like any chat,
  but never saves a note on its own: when Digby wants to create or change a
  note, you get a confirm card, and the note is written only when you confirm.
- Searches your synced [work files](WORK_SYNC.md) only when the instance's
  **Embeddings** seat is a self-hosted endpoint (your question would otherwise
  go to a hosted embedding model); otherwise Digby says it cannot here.

**Does not:**

- Delete or hide anything — **your transcript stays in your account** exactly
  where it was, and you can turn ghost mode off at any time.
- Make you anonymous to the instance: the conversation is still yours, in
  your account, under the instance's normal data handling.

**Branch from here** is not offered in a ghost conversation: a branch is a
normal chat, so its next turn would send the copied private transcript to the
instance's normal models. Turn ghost mode off first if you want a branch.
**Regenerate** and **Edit** work as usual and stay in ghost mode.

If you need a conversation to stay out of memory and learning, flip ghost
mode on before you start it — on the home screen, press the ghost button
beside the composer before your first message. Turning it on in an existing
chat applies from the next turn onward.

## Voice in a ghost conversation

The **mic** (push-to-talk) and **Read aloud** send your words somewhere to be
turned into text or speech: the instance's **Speech-to-text** and
**Text-to-speech** models, which by default are hosted services (Alibaba
DashScope). In Chrome and Edge the mic normally uses the browser's own speech
recognition instead, which sends your voice to the browser's maker. None of
these is the admin's private endpoint, so in a ghost conversation:

- **The mic and Read aloud are off.** They stay visible but greyed out; hover
  them for the reason ("speech in a ghost chat would leave the private
  endpoint"). Pressing them records nothing, sends nothing and reads nothing.
- **Unless the speech model is self-hosted.** If the admin has assigned the
  **Speech-to-text (ASR)** seat to a self-hosted endpoint, the mic works in
  ghost conversations; if the **Text-to-speech** seat is self-hosted, Read
  aloud works (**Account → Admin → Endpoints → Model roles**). The bundled
  self-hosted speech-to-text service (`STT_BASE_URL`) counts when no model is
  assigned to the seat. "Self-hosted" uses the same test as the sovereign
  egress guard: the endpoint's address is not a hosted model API, or the
  operator allowed that host explicitly with `SOVEREIGN_EGRESS_ALLOW_HOSTS`.
  The built-in DashScope speech models are a hosted model API, so they do not
  qualify unless the operator allowed their host that way.
- **Even then, the mic never uses the browser's own recognition.** It records
  while you speak and the recording is transcribed by the self-hosted
  speech-to-text when you press the mic again. In the Mac app the mic is off
  in ghost conversations, because the app's recognizer is Apple's.
- **No fallback.** If the self-hosted speech service fails during a ghost
  conversation, you see the error. Digby never retries on a hosted service,
  as it would in a normal chat.
- **The server enforces it.** Every mic and Read aloud request names its
  chat. The server reads that chat's ghost setting itself and refuses ghost
  speech unless the seat is self-hosted, so an old browser tab or a direct API
  call cannot get around the switch.
- **Hands-free voice** is not offered in a ghost conversation.
- On the **home screen**, with the ghost button pressed for the new chat, the
  mic follows the same rule. **Guests** never have the mic or Read aloud in a
  ghost conversation.

If you turn ghost mode on while the browser's own recognition is listening,
or while an answer is being read aloud, it stops at once.
