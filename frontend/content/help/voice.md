# Voice in chat

You can talk to Digby instead of typing, and have its answers read to you.
There are three ways to use voice: the mic button, Read aloud, and hands-free
voice.

## The mic button (push-to-talk)

Press the **mic** beside the composer, speak, and press it again. What you
said is written into the composer. It is not sent until you press Enter or
the send button, and sending turns the mic off.

In Chrome and Edge the words appear while you speak (the browser's own
speech recognition). In other browsers the recording is transcribed by your
Digby instance's speech-to-text when you press the mic again. In the Mac app
the mic uses the app's own recorder (**⇧⌘Space**, Voice → Push to Talk).

## Read aloud

Every answer has a **speaker** button under it. Press it to hear the answer;
press it again to stop. Audio starts after the first sentence is ready, and
the rest is prepared while it plays. Read aloud uses your instance's
text-to-speech. A self-hosted instance with no text-to-speech model has no
read aloud.

## Hands-free voice

Hands-free voice is a spoken conversation without pressing anything for each
turn. The microphone stays open, Digby notices when you start and stop
talking, sends what you said, reads the answer aloud, and listens again.

**Turning it on.** In an open chat, press the **hands-free** button (the
sound-wave icon, next to the mic). It is not offered in a ghost-mode chat:
hands-free sends every utterance to speech-to-text and every answer to
read-aloud automatically, and those services are not the ghost endpoint. The first time, your browser asks for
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

**Turning it off.** Press the hands-free button again, or press **Esc**. It
also turns off when you turn on ghost mode, when you switch to another chat, when the tab stays in the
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

- Signed-in users, in an open chat. On the home screen, send your first
  message (typed, or with the mic button), then turn hands-free on in the
  chat that opens.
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
