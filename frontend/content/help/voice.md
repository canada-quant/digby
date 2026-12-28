# Voice in chat

You can talk to Digby instead of typing, and have its answers read to you.
There are three ways to use voice: the mic button, Read aloud, and hands-free
voice. A recording you attach can also be transcribed with each speaker
labelled (see [Who said what](#who-said-what-speaker-labels)).

## The mic button (push-to-talk)

Press the **mic** beside the composer, speak, and press it again. What you
said is written into the composer. It is not sent until you press Enter or
the send button, and sending turns the mic off.

In Chrome and Edge the words appear while you speak (the browser's own
speech recognition). In other browsers the recording is transcribed by your
Digby instance's speech-to-text when you press the mic again. In the Mac app
the mic uses the app's own recorder (**⇧⌘Space**, Voice → Push to Talk).

In a ghost-mode chat the mic is greyed out (hover it for the reason), because
your voice would leave the admin's private endpoint. The exception is an
instance whose speech-to-text is self-hosted: there the mic works in ghost
chats, never uses the browser's own recognition (it records, and the
recording is transcribed when you press the mic again), and never falls back
to a hosted service. In the Mac app the mic is off in ghost chats. See
[Ghost mode](GHOST_MODE.md).

## Read aloud

Every answer has a **speaker** button in the action row under it — the row
with **Copy** and **Report issue**; on desktop, hover the answer (or tab to
it) to reveal the row. Press it to hear the answer; press it again to stop.
Audio starts after the first sentence is ready, and the rest is prepared
while it plays. Read aloud uses your instance's text-to-speech; where the
server path is unavailable the page falls back to the browser's built-in
voice. A self-hosted instance with no text-to-speech model has no read aloud
until an admin assigns one under **Account → Admin → Endpoints → Model roles**
(the **Text-to-speech** seat).

**If nothing plays.** Read aloud shows a short reason under the answer
instead of failing silently:

- The browser blocked audio — press the speaker button again (inside the tap)
  to allow sound.
- No voices are installed on the device — install a system voice, or use an
  instance with text-to-speech configured.
- The instance's text-to-speech service is unavailable right now and this
  browser has no built-in voice to fall back on.
- Otherwise, check that your device volume is up and the output is not muted
  or routed to another speaker.

In a ghost-mode chat Read aloud is greyed out (hover it for the reason),
unless the instance's text-to-speech is self-hosted. Then it works there,
with no fallback to a hosted service. See [Ghost mode](GHOST_MODE.md).

## Hands-free voice

Hands-free voice is a spoken conversation without pressing anything for each
turn. The microphone stays open, Digby notices when you start and stop
talking, sends what you said, reads the answer aloud, and listens again.

**Turning it on.** On the home screen or in an open chat, press the
**hands-free** button (the sound-wave icon, next to the mic). It is not
offered in a ghost-mode chat, or on the home screen while the ghost button is
on (the chat it starts would be a ghost chat): hands-free sends every
utterance to speech-to-text and every answer to read-aloud automatically, and
those services are not the ghost endpoint. The first time, your browser asks for
microphone permission. A small label next to the button shows what is
happening:

- **Listening**: waiting for you to talk.
- **Hearing you**: you are speaking.
- **Thinking**: your words are being transcribed, or Digby is answering.
- **Speaking**: Digby is reading its answer.

Screen readers announce each change.

**Talking.** Speak normally. When you stop for about a second, what you said
is sent as a message. Short noises such as a click or a tap on the desk are
ignored. Each thing you say is sent the same way as typing it and pressing
Enter, with the same rules. If Digby is still answering, your message waits
in the queue behind the answer. Text you had typed stays in the composer.

**Interrupting.** Start talking while Digby is reading an answer and it stops
reading at once and listens to you. The answer on screen is not changed.

**Starting from the home screen.** Turn hands-free on in the home composer
and just talk. The first thing you say starts a new chat, the same as typing
it and pressing Enter. Hands-free stays on in that chat: the microphone is
not closed or asked for again, the answer is read aloud, and you can keep
talking or interrupt as usual. Anything you say before the first answer
starts is sent after your first message, in order. A message you type on the
home screen while hands-free is on starts the chat the same way. Text you had
half typed on the home screen stays there. If the new chat cannot be created,
hands-free turns off and the microphone is released.

**Turning it off.** Press the hands-free button again, or press **Esc**. It
also turns off when you turn on ghost mode (in a chat, or the ghost button on
the home screen), when you switch to another chat (opening a different chat
from the home screen counts), when the tab stays in the
background for 3 minutes, or when the microphone is disconnected. When it
turns off, the microphone is released and your browser's recording indicator
goes away.

**What is sent, and where.** Your browser measures only how loud the
microphone is, on your device. Recording starts when you start to speak, and
only the finished piece of speech is sent to your Digby instance's
speech-to-text, the same service the mic button uses. Nothing is streamed
while you are quiet. Hands-free voice uses no other services: a self-hosted
or air-gapped instance uses its own speech-to-text and text-to-speech
models.

**Where it is available.**

- Signed-in users, on the home screen and in an open chat.
- Digby Kids accounts too: they already have the mic button and Read aloud,
  and messages spoken hands-free follow the same rules as typed ones.
- Not for guests or coding sessions.
- Not in the Mac app, which has its own voice mode: Voice → Push to Talk,
  with **Speak Replies Automatically**.
- Browsers with microphone and Web Audio support: current Chrome, Edge,
  Firefox and Safari.

**Tips.**

- Headphones work best. With speakers, your browser's echo cancellation stops
  Digby from hearing its own voice, and you need to speak a little more
  firmly to interrupt it.
- If your instance has no text-to-speech, hands-free still sends what you
  say. Answers appear on screen but are not read aloud, and Digby stops
  trying after the first one.
- On phones, the browser may stop the microphone when the screen locks or you
  switch apps. Turn hands-free on again when you come back.

## Who said what (speaker labels)

An audio file you attach to a chat (a meeting, an interview, a voice memo)
shows a player. Under it, press **Transcribe**. The transcript comes back
split by speaker: **S1** is whoever speaks first, **S2** the next new voice,
and so on. Each speaker has a colour, shown in the legend above the
transcript, and each line starts with the time it was said.

**How many speakers.** Next to **Transcribe**, **Speakers** is set to
**Auto**: Digby works out how many people are talking. If you know the
number, choose it before you press **Transcribe**. This is the most useful
thing you can do for accuracy: two similar voices that Auto merged into one
speaker are separated when you say there are two.

**Renaming speakers.** Press the pencil next to a speaker in the legend, type
a name (for example "Priya") and press Enter. Every line by that speaker
changes. Esc cancels, and an empty name goes back to S1. Names are kept in
your browser for that recording only. They are not saved to the chat and
nobody else sees them.

**Where it works.** Speaker labels need your instance's own speech-to-text:
the bundled `stt` service (the Digby-built image), or an admin-registered
self-hosted endpoint running it. If your instance uses a hosted
speech-to-text service, you still get the transcript, without speakers, and a
note under it says why. Nothing about the recording is sent anywhere extra to
find speakers: the same service that transcribes it does it, on the same
machine.

**Ghost mode.** In a ghost-mode chat, **Transcribe** follows the same rule as
the mic. It works only when speech-to-text is self-hosted, and otherwise
explains that it is off.

**Not for live voice.** The mic button and hands-free voice are one speaker
(you), so they never label speakers.

### What to expect

- **Accuracy.** Two to four clearly different voices on a reasonable
  recording are separated reliably. Each voice keeps its label through the
  whole file. It is less reliable when voices are similar (same gender, age
  and accent) or there are many speakers, when people talk over each other
  (overlapping words go to whoever is louder), on noisy or echoey recordings,
  and for very short interjections. A "yes" under half a second takes the
  label of the speech around it. Under about three seconds in total, a
  speaker may be merged into the nearest voice unless you set the number of
  speakers. When voices are merged, set **Speakers** to the right number and
  transcribe again. When one voice is split in two, rename both to the same
  name.
- **Speed.** Separating speakers runs on the speech-to-text machine's CPU,
  at the same time as the transcription. On a 4-core server it adds roughly
  1 to 6 seconds of CPU per minute of speech. A long meeting takes
  noticeably longer than a voice note.
- **How many.** The **Speakers** list goes up to 6. Auto finds at most 8
  unless the admin changes it, and the service accepts up to 16 when asked
  directly.

### For admins

The Digby-built `stt` image (`docker/images/stt`) separates speakers with no
hosted dependency. Everything is baked into the image at build time, so it
works air-gapped:

1. Silero VAD (already in the image) finds the speech.
2. The speech is cut into 1.5 s windows every 0.75 s. Each window becomes a
   voiceprint from the speaker-embedding model, 3D-Speaker CAM++
   (Apache-2.0, 28 MB, pinned by URL and sha256 like the VAD).
3. The voiceprints are grouped: agglomerative clustering on cosine
   similarity, stopped at a similarity threshold, or at exactly the number
   of speakers asked for.
4. Each transcribed word goes to the speaker whose speech it overlaps most.
   A sentence that spans a change of speaker is split at that word.

It costs about 100 MB more memory than plain transcription.

**The service API** (on `POST /v1/audio/transcriptions`, multipart). Send
`diarize=true`, and optionally `num_speakers` (exact count) or
`min_speakers` / `max_speakers` (bounds), each 1–16. The answer is JSON:

```json
{
  "text": "Hello there. Hi, how are you?",
  "speakers": ["S1", "S2"],
  "segments": [
    { "speaker": "S1", "start": 0.5, "end": 1.4, "text": "Hello there." },
    { "speaker": "S2", "start": 4.0, "end": 5.3, "text": "Hi, how are you?" }
  ],
  "turns": [
    { "speaker": "S1", "start": 0.4, "end": 3.1 },
    { "speaker": "S2", "start": 3.6, "end": 6.5 }
  ]
}
```

`turns` is who spoke when, including speech the transcription produced no
words for (useful for talk time). A request without `diarize=true` is answered
exactly as before, byte for byte. `GET /v1/audio/capabilities` reports
`{"diarization": {"enabled": true, …}}` so a client can check first.

**Tuning** (environment of the `stt` container):

- `PARAKEET_SPEAKER_THRESHOLD` is the cosine similarity at which two voices
  count as one (default `0.25`). Raise it if separate people are merged too
  often; lower it if one person is split.
- `PARAKEET_SPEAKER_MAX_SPEAKERS` is the most speakers Auto may find
  (default `8`, at most `16`).
- `PARAKEET_SPEAKER_DIARIZATION=false` turns the feature off. The
  capabilities answer then says so.

**In Digby.** `POST /api/digby/transcribe` takes `diarize: true` plus
`numSpeakers` / `minSpeakers` / `maxSpeakers`. Digby sends `diarize=true` only
to a self-hosted speech-to-text seat whose server advertises it. Any other
seat gets the plain request, and the answer has `speakers: null` and a
`speakersReason`:

- `hosted_provider` means the seat is a hosted service. None of the hosted
  options separates speakers natively, so none is asked to.
- `seat_unsupported` means the server does not advertise diarization, for
  example stock parakeet or an older image.
- `diarization_failed` means the server advertised it but the request
  failed. The same seat then answered the plain request.

`GET /api/digby/speech/capabilities` answers
`{ diarization, reason, maxSpeakers }` for the seat that would answer first.
Ghost and sovereign rules are unchanged. A ghost chat still uses only a
self-hosted first seat, and diarization never adds a fallback.
