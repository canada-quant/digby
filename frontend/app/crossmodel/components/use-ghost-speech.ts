'use client';

/**
 * useGhostSpeech (2026-11-19) — may the mic and Read aloud run in THIS ghost
 * conversation?
 *
 * docs/GHOST_MODE.md: no part of a ghost conversation routes through a model
 * the admin did not designate. Push-to-talk transcription and Read aloud call
 * the instance's speech seats, which default to a hosted provider — so in a
 * ghost conversation both are OFF unless the server reports the seat is a
 * self-hosted endpoint (GET /speech/ghost-status — the same decision the
 * speech routes enforce with 409 GHOST_SPEECH_REFUSED).
 *
 * Fail-closed: while the status is loading, when it cannot be read, and for
 * guests (the speech routes are signed-in only — a guest never asks), both
 * answers are false. Outside ghost mode nothing is fetched and both are true.
 * One request per minute at most, shared by every caller on the page.
 */

import { useEffect, useState } from 'react';
import { voiceApi, type GhostSpeechStatus } from '@/lib/api/crossmodel';

export const GHOST_SPEECH_CLOSED: GhostSpeechStatus = Object.freeze({ asrSelfHosted: false, ttsSelfHosted: false });
const OPEN: GhostSpeechStatus = Object.freeze({ asrSelfHosted: true, ttsSelfHosted: true });
const STATUS_TTL_MS = 60_000;

let cached: { at: number; status: Promise<GhostSpeechStatus> } | null = null;

/** The instance's ghost speech status (cached for a minute; a failed read is never cached). */
export function loadGhostSpeechStatus(): Promise<GhostSpeechStatus> {
  const now = Date.now();
  if (cached && now - cached.at < STATUS_TTL_MS) return cached.status;
  const status = voiceApi.ghostSpeechStatus().catch(() => {
    cached = null;
    return GHOST_SPEECH_CLOSED;
  });
  cached = { at: now, status };
  return status;
}

/** Test hook — forget the cached status. */
export function __resetGhostSpeechStatusForTests(): void {
  cached = null;
}

/**
 * The speech posture for one conversation.
 * @param ghost     the open conversation is in ghost mode (or, on the home
 *                  composer, the next chat is armed for it)
 * @param signedIn  the viewer is signed in (guests never read the status)
 * @returns `asrSelfHosted` — the mic may run; `ttsSelfHosted` — Read aloud may
 *          run. Both true outside ghost mode.
 */
export function useGhostSpeech(ghost: boolean, signedIn: boolean): GhostSpeechStatus {
  const [status, setStatus] = useState<GhostSpeechStatus>(GHOST_SPEECH_CLOSED);
  const ask = ghost && signedIn;
  useEffect(() => {
    if (!ask) return;
    let live = true;
    void loadGhostSpeechStatus().then((s) => { if (live) setStatus(s); });
    return () => { live = false; };
  }, [ask]);
  if (!ghost) return OPEN;
  return ask ? status : GHOST_SPEECH_CLOSED;
}
